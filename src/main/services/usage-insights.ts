import {
  USAGE_CACHE_SEMANTICS, USAGE_DIMENSIONS, USAGE_LEDGER_PROVIDERS, USAGE_OUTLIER_LIMITS,
  type UsageAdvisorySignals, type UsageCacheSemantics, type UsageDimension, type UsageInsightRow,
  type UsageInsights, type UsageInsightsQuery, type UsageInsightTotals, type UsageLedgerTurn, type UsageOutlier, type UsageQuotaPacing,
} from '../../shared/usage-ledger';
import { localDayStart, localDayString } from '../../shared/local-day';
import { linearWeeklyTargetBp } from './helper-quota-pacing';
import { measureQuotaBurn, pacePercent, PROJECTION_LOOKBACKS, quotaBars } from '../../shared/quota-pace';
import { peekProviderQuota, peekQuotaWindowTimes } from './provider-quota';
import { quotaHistory } from './quota-history';
import {
  activeUsageStoreDir, projectLedgerTurn, readStoredUsage, readUsageLedgerPreferences, readUsageStoreCoverage,
  recordingUsageLedger, usageStoreDir, usageStoreFiles,
} from './usage-attribution-store';
import { addUsageRunSpan, coveredByUsageRun, usageNativeSession, type UsageRunSpans } from './usage-backfill';
import { getLogDir } from '../telemetry/local-control';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const SERIES_LIMIT = 60;
const BREAKDOWN_LIMIT = 12;
const OUTLIER_LIMIT = 8;
const QUOTA_MAX_AGE = 30 * 60_000;
const MISSING = '(unattributed)';

/** Where a timeframe begins: local midnight on this computer. Day files stay UTC (see readLedgerWindow). */
export function usageQueryStart(query: UsageInsightsQuery, now: number): number | null {
  switch (query.timeframe ?? '7d') {
    case 'today': return localDayStart(now);
    case '7d': return localDayStart(now, 6);
    case '30d': return localDayStart(now, 29);
    case '90d': return localDayStart(now, 89);
    case 'ytd': return new Date(new Date(now).getFullYear(), 0, 1).getTime();
    case 'all': return null;
  }
}

function keyOf(turn: UsageLedgerTurn, key: UsageDimension): string {
  if (key === 'sessionId') return turn.sessionId ?? turn.nativeSessionId ?? MISSING;
  return turn[key] ?? MISSING;
}

function matchesUsage(turn: UsageLedgerTurn, query: UsageInsightsQuery): boolean {
  return USAGE_DIMENSIONS.every((key) => query[key] === undefined
    || query[key] === keyOf(turn, key) || (key === 'sessionId' && query[key] === turn.nativeSessionId));
}

export function defaultUsageLedgerDir(): string {
  return activeUsageStoreDir() ?? usageStoreDir(getLogDir());
}

/** Read only the UTC day files that overlap the local period, and let live attribution own overlapping usage. */
export async function readLedgerWindow(query: UsageInsightsQuery, dir = defaultUsageLedgerDir(), now = Date.now()) {
  const sinceMs = usageQueryStart(query, now);
  const since = sinceMs === null ? null : localDayString(sinceMs);
  const firstFileDay = sinceMs === null ? undefined : new Date(sinceMs).toISOString().slice(0, 10);
  const prefs = readUsageLedgerPreferences(dir);
  const files = usageStoreFiles(dir, firstFileDay, now);
  const rows = new Map<string, UsageLedgerTurn>();
  const liveSessions = new Set<string>();
  const unlinked: UsageRunSpans = new Map();
  const { damagedDay } = await readStoredUsage(files ?? [], (record) => {
    const turn = projectLedgerTurn(record);
    if (!turn?.recordId) return;
    const at = Date.parse(turn.timestamp);
    if (at > now || at <= (prefs.clearedAt ?? -Infinity) || (sinceMs !== null && at < sinceMs)) return;
    const session = usageNativeSession(turn);
    if (turn.sourceKind === 'live' && turn.provider) {
      if (session) liveSessions.add(session);
      else addUsageRunSpan(unlinked, turn);
    }
    if (matchesUsage(turn, query)) rows.set(turn.recordId, rows.get(turn.recordId) ?? turn);
  }, true);
  if (readUsageLedgerPreferences(dir).clearedAt !== prefs.clearedAt) throw new Error('Usage history changed during the read.');
  const turns = [...rows.values()].filter((turn) => {
    if (turn.sourceKind !== 'backfill') return true;
    const session = usageNativeSession(turn);
    return (!session || !liveSessions.has(session)) && !coveredByUsageRun(unlinked, turn.provider, Date.parse(turn.timestamp));
  });
  const recorded = readUsageStoreCoverage(dir, now).startMs;
  const afterDamage = damagedDay ? Date.parse(damagedDay) + DAY_MS : 0;
  const coverage = recorded !== undefined && afterDamage <= now ? Math.max(recorded, afterDamage) : undefined;
  return {
    turns, since, sinceMs, coverageStart: coverage !== undefined ? new Date(coverage).toISOString() : null,
    partialHistory: !files || !recordingUsageLedger() || coverage === undefined || sinceMs === null || coverage > sinceMs,
  };
}

function safeInput(turn: UsageLedgerTurn): number | undefined {
  if (turn.input === undefined) return undefined;
  return turn.cacheSemantics === 'anthropic_additive'
    ? turn.input + (turn.cachedInput ?? 0) + (turn.cacheWrite ?? 0) : turn.input;
}

type Summed = 'input' | 'uncachedInput' | 'output' | 'cachedInput' | 'cacheWrite' | 'reasoning' | 'costUsdEquiv';
const SUMMED: Summed[] = ['input', 'uncachedInput', 'output', 'cachedInput', 'cacheWrite', 'reasoning', 'costUsdEquiv'];

interface TotalsAccumulator {
  counts: Pick<UsageInsightTotals, 'turns' | 'backfilledTurns' | 'partialTurns' | 'unreportedTurns' | 'costReportedTurns' | 'cacheHitReportedTurns' | 'cacheWriteReportedTurns'>;
  sum: Record<Summed, number | null>;
  hits: number;
  hitInput: number;
  writes: number;
  writeInput: number;
  pairedTokens: number;
  pairedTurns: number;
}

function accumulator(): TotalsAccumulator {
  return {
    counts: { turns: 0, backfilledTurns: 0, partialTurns: 0, unreportedTurns: 0, costReportedTurns: 0, cacheHitReportedTurns: 0, cacheWriteReportedTurns: 0 },
    sum: { input: null, uncachedInput: null, output: null, cachedInput: null, cacheWrite: null, reasoning: null, costUsdEquiv: null },
    hits: 0, hitInput: 0, writes: 0, writeInput: 0, pairedTokens: 0, pairedTurns: 0,
  };
}

function addTurn(acc: TotalsAccumulator, turn: UsageLedgerTurn): void {
  const { counts, sum } = acc;
  const input = safeInput(turn);
  const { cachedInput, cacheWrite, cacheSemantics } = turn;
  const inclusive = cacheSemantics === 'openai_inclusive';
  const additive = cacheSemantics === 'anthropic_additive';
  const uncachedInput = additive ? turn.input
    : inclusive && input !== undefined && cachedInput !== undefined ? Math.max(0, input - cachedInput) : undefined;
  counts.turns += turn.turns;
  if (turn.sourceKind === 'backfill') counts.backfilledTurns += turn.turns;
  if (turn.completeness === 'partial') counts.partialTurns += turn.turns;
  if (turn.completeness === 'unreported') counts.unreportedTurns += turn.turns;
  if (turn.costUsdEquiv !== undefined) counts.costReportedTurns += turn.turns;
  const fields = { ...turn, input, uncachedInput };
  for (const field of SUMMED) {
    const number = fields[field];
    if (number !== undefined) sum[field] = (sum[field] ?? 0) + number;
  }
  if (input !== undefined && turn.output !== undefined) {
    acc.pairedTokens += input + turn.output;
    acc.pairedTurns += turn.turns;
  }
  if ((additive || inclusive) && input !== undefined && input > 0) {
    if (cachedInput !== undefined && cachedInput <= input) {
      acc.hits += cachedInput;
      acc.hitInput += input;
      counts.cacheHitReportedTurns += turn.turns;
    }
    if (cacheWrite !== undefined && cacheWrite <= input) {
      acc.writes += cacheWrite;
      acc.writeInput += input;
      counts.cacheWriteReportedTurns += turn.turns;
    }
  }
}

function totals(acc: TotalsAccumulator): UsageInsightTotals {
  return {
    ...acc.counts, ...acc.sum,
    pairedTurns: acc.pairedTurns,
    tokensPerTurn: acc.pairedTurns ? acc.pairedTokens / acc.pairedTurns : null,
    costUsdPerTurn: acc.counts.costReportedTurns ? acc.sum.costUsdEquiv! / acc.counts.costReportedTurns : null,
    cacheHitRatio: acc.hitInput > 0 ? acc.hits / acc.hitInput : null,
    cacheWriteRatio: acc.writeInput > 0 ? acc.writes / acc.writeInput : null,
  };
}

const tokenTotal = (value: Pick<UsageInsightTotals, 'input' | 'output'>): number | null =>
  value.input === null && value.output === null ? null : (value.input ?? 0) + (value.output ?? 0);
const rank = (a: UsageInsightRow, b: UsageInsightRow): number =>
  (tokenTotal(b.totals) ?? -1) - (tokenTotal(a.totals) ?? -1) || b.totals.turns - a.totals.turns || a.id.localeCompare(b.id);

function newDimensionMap(): Record<UsageDimension, Map<string, TotalsAccumulator>> {
  return { provider: new Map(), model: new Map(), projectId: new Map(), agentId: new Map(), sessionId: new Map() };
}

function addTo<K>(map: Map<K, TotalsAccumulator>, key: K, turn: UsageLedgerTurn): void {
  const acc = map.get(key) ?? accumulator();
  addTurn(acc, turn);
  map.set(key, acc);
}

function outlierReasons(value: UsageInsightTotals, average: number | null): UsageOutlier['reasons'] {
  const reasons: UsageOutlier['reasons'] = [];
  const limits = USAGE_OUTLIER_LIMITS;
  if (value.turns >= limits.turns) reasons.push('high_turn_count');
  if ((value.cacheWriteRatio ?? 0) >= limits.cacheWriteRatio && value.cacheHitRatio !== null && value.cacheHitRatio < limits.cacheHitRatio) reasons.push('cache_write_heavy');
  if (value.tokensPerTurn !== null && value.tokensPerTurn >= Math.max(limits.tokensPerTurn, (average ?? 0) * limits.averageMultiple)) reasons.push('high_tokens_per_turn');
  return reasons;
}

/** Hours within one local day (up to 25 across a DST change), else whole local days. */
function timelineBuckets(start: number, now: number) {
  if (now - start <= DAY_MS + HOUR_MS) {
    const interval = Math.max(1, Math.ceil((now - start + 1) / (SERIES_LIMIT * HOUR_MS))) * HOUR_MS;
    return {
      bucketStart: (index: number) => start + interval * index,
      indexOf: (at: number) => Math.floor((at - start) / interval),
    };
  }
  // A DST day is 23 or 25 hours long, so round rather than divide exactly.
  const dayOf = (at: number) => Math.round((localDayStart(at) - start) / DAY_MS);
  const days = Math.max(1, Math.ceil((dayOf(now) + 1) / SERIES_LIMIT));
  return {
    bucketStart: (index: number) => localDayStart(start, -index * days),
    indexOf: (at: number) => Math.floor(dayOf(at) / days),
  };
}

type RowContext = Pick<UsageInsightRow, 'provider' | 'agentId' | 'projectId' | 'lastTimestamp'>;

/** Who and when behind a session or agent row. A later turn can name what an earlier one didn't. */
function addContext(map: Map<string, RowContext>, id: string, turn: UsageLedgerTurn): void {
  if (id === MISSING) return;
  const row = map.get(id) ?? {};
  for (const field of ['provider', 'agentId', 'projectId'] as const) {
    if (turn[field] !== undefined) row[field] ??= turn[field];
  }
  if (!row.lastTimestamp || Date.parse(turn.timestamp) > Date.parse(row.lastTimestamp)) row.lastTimestamp = turn.timestamp;
  map.set(id, row);
}

export function rollupUsageInsights(turns: readonly UsageLedgerTurn[], sinceMs: number | null, now: number) {
  const map = newDimensionMap();
  const context = { sessionId: new Map<string, RowContext>(), agentId: new Map<string, RowContext>() };
  const buckets = new Map<number, { turns: number; tokens: number | null }>();
  const cache = new Map<UsageCacheSemantics, TotalsAccumulator>();
  const overall = accumulator();
  const oldest = turns.reduce((earliest, turn) => Math.min(earliest, Date.parse(turn.timestamp)), now);
  const { bucketStart, indexOf } = timelineBuckets(sinceMs ?? localDayStart(oldest), now);
  for (const turn of turns) {
    addTurn(overall, turn);
    addTo(cache, turn.cacheSemantics, turn);
    for (const dimension of USAGE_DIMENSIONS) addTo(map[dimension], keyOf(turn, dimension), turn);
    addContext(context.sessionId, keyOf(turn, 'sessionId'), turn);
    addContext(context.agentId, keyOf(turn, 'agentId'), turn);
    const index = indexOf(Date.parse(turn.timestamp));
    const bucket = buckets.get(index) ?? { turns: 0, tokens: null };
    bucket.turns += turn.turns;
    const tokens = tokenTotal({ input: safeInput(turn) ?? null, output: turn.output ?? null });
    if (tokens !== null) bucket.tokens = (bucket.tokens ?? 0) + tokens;
    buckets.set(index, bucket);
  }
  const total = totals(overall);
  const breakdowns = {} as UsageInsights['breakdowns'];
  for (const dimension of USAGE_DIMENSIONS) {
    const sorted = [...map[dimension]].map(([id, acc]) => ({ id, totals: totals(acc) })).sort(rank);
    const known = dimension === 'sessionId' || dimension === 'agentId' ? context[dimension] : undefined;
    breakdowns[dimension] = sorted.slice(0, BREAKDOWN_LIMIT).map((row) => ({ ...row, ...known?.get(row.id) }));
  }
  const matches: UsageOutlier[] = [];
  for (const [id, row] of context.sessionId) {
    const value = totals(map.sessionId.get(id)!);
    const reasons = outlierReasons(value, total.tokensPerTurn);
    if (reasons.length) matches.push({ ...row, id, totals: value, reasons });
  }
  return {
    totals: total,
    cache: USAGE_CACHE_SEMANTICS.flatMap((semantics) => {
      const acc = cache.get(semantics);
      return acc ? [{ semantics, totals: totals(acc) }] : [];
    }),
    timeline: Array.from({ length: indexOf(now) + 1 }, (_, index) => ({
      start: new Date(bucketStart(index)).toISOString(),
      end: new Date(Math.min(now, bucketStart(index + 1))).toISOString(),
      ...(buckets.get(index) ?? { turns: 0, tokens: null }),
    })),
    breakdowns,
    outliers: matches.sort((a, b) => b.reasons.length - a.reasons.length || rank(a, b)).slice(0, OUTLIER_LIMIT),
    truncated: matches.length > OUTLIER_LIMIT || USAGE_DIMENSIONS.some((dimension) => map[dimension].size > BREAKDOWN_LIMIT),
  };
}

export function usageQuotaPacing(query: UsageInsightsQuery, now: number,
  deps = { read: peekProviderQuota, times: peekQuotaWindowTimes, history: quotaHistory }): UsageQuotaPacing[] {
  const out: UsageQuotaPacing[] = [];
  for (const provider of USAGE_LEDGER_PROVIDERS) {
    if (query.provider && provider !== query.provider) continue;
    const quota = deps.read(provider, { now });
    if (quota.state === 'unknown') continue;
    const times = deps.times(provider);
    const history = deps.history(provider);
    for (const bar of quotaBars(quota)) {
      const { key, usedPercent } = bar;
      if ((key !== 'weekly' && key !== 'fiveHour') || quota[key]?.syntheticReset || quota.incompleteWindows?.includes(key) || usedPercent === null
        || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100 || !bar.resetsAt) continue;
      const resetsAt = Date.parse(bar.resetsAt);
      const observedAt = times[key];
      if (!Number.isFinite(resetsAt) || resetsAt <= now || !Number.isFinite(observedAt) || observedAt > now || now - observedAt > QUOTA_MAX_AGE) continue;
      const sample = PROJECTION_LOOKBACKS.map((lookback) => ({
        lookback: lookback.id, burn: measureQuotaBurn(history[key] ?? [], resetsAt, now, lookback),
      })).find(({ burn }) => burn !== undefined);
      const rate = sample?.burn?.perMs;
      const exhaustion = bar.limitReached || usedPercent >= 100 ? now
        : rate && rate > 0 ? observedAt + (100 - usedPercent) / rate : null;
      const linear = pacePercent(bar, now);
      out.push({
        provider, window: key, usedPercent, observedAt, resetsAt,
        pacePercent: linear === undefined ? null : key === 'weekly' ? linearWeeklyTargetBp(10_000, resetsAt - now) / 100 : linear,
        burnPerHour: rate === undefined ? null : rate * HOUR_MS,
        projectedExhaustionAt: exhaustion === null || exhaustion > resetsAt ? null : Math.max(now, exhaustion),
        projectedRemainingPercent: rate === undefined ? null : Math.max(0, 100 - usedPercent - rate * (resetsAt - observedAt)),
        lookback: sample?.lookback ?? null,
      });
    }
  }
  return out;
}

export function usageAdvisories(windows: readonly UsageQuotaPacing[], now: number): UsageAdvisorySignals {
  return {
    thresholds: windows.map((item) => ({
      metric: 'quota_used_percent', provider: item.provider, window: item.window,
      value: item.usedPercent, observedAt: item.observedAt, resetsAt: item.resetsAt,
    })),
    autoRuleHints: windows.flatMap<UsageAdvisorySignals['autoRuleHints'][number]>(({ provider, window, usedPercent, projectedRemainingPercent, resetsAt }) => {
      if (window !== 'weekly') return [];
      if (usedPercent >= 90) return [{ provider, resetsAt, kind: 'review_preference' as const }];
      return resetsAt - now <= 48 * HOUR_MS && (projectedRemainingPercent ?? 0) >= 20
        ? [{ provider, resetsAt, kind: 'review_expiring_headroom' as const }] : [];
    }),
  };
}

export async function readUsageInsights(filters: UsageInsightsQuery, dir = defaultUsageLedgerDir(), now = Date.now()): Promise<UsageInsights> {
  const query = { ...filters, timeframe: filters.timeframe ?? '7d' } as const;
  const { turns, since, sinceMs, coverageStart, partialHistory } = await readLedgerWindow(query, dir, now);
  const quotaPacing = usageQuotaPacing(query, now);
  return {
    version: 1, query, readAt: new Date(now).toISOString(), since, coverageStart, partialHistory,
    ...rollupUsageInsights(turns, sinceMs, now), quotaPacing, advisorySignals: usageAdvisories(quotaPacing, now),
  };
}
