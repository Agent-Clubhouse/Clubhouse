/**
 * A helper eval's token figures (#5937, docs/helper-evals.md), worked out from
 * the usage store's own lines. Pure: helper-evals-capture.ts reads the lines,
 * and the shared rollup (usage-rollup.mjs) adds them up.
 *
 * Each reading covers the helper's whole life so far and replaces the last one,
 * so reading twice adds nothing. Only when the store has since lost lines an
 * earlier reading counted are the earlier figures carried over, and only newer
 * lines added to them.
 *
 * Coverage is `complete` only when nothing speaks against it: any doubt is
 * named in `gaps` and makes it `partial`.
 */
import type { ChatDriverId } from '../../shared/chat/capabilities';
import type { HelperEvalTokenTotals, HelperLifecycleEvalRecord, HelperModelUsage, HelperUsageCapture, HelperUsageGap } from '../../shared/helper-evals';
import { rollupUsage, USAGE_ROLLUP_FIGURES, type UsageRollupTotals } from '../../shared/usage-rollup.mjs';
import { usageTurnTime } from './usage-attribution-store';

const MAX_MODELS = 16;

/** Drivers whose protocol has no token figures (docs/usage-attribution.md). */
const DRIVERS_WITHOUT_USAGE: ReadonlySet<unknown> = new Set<unknown>(['antigravity_acp' satisfies ChatDriverId]);

export interface HelperUsageReading {
  startedAtMs: number;
  finishedAtMs: number;
  /** The usage store's records since the helper was created. Absent when they couldn't be read. */
  records?: readonly unknown[];
  /** What the store can't vouch for. */
  gaps?: readonly HelperUsageGap[];
}

type Meta = Record<string, unknown>;
const metaOf = (record: unknown): Meta => (record as { meta: Meta }).meta;

/** This helper's finished turns and runs. A running total is never one of them, whatever its line says. */
function isOwnTurn(record: unknown, helperId: string): boolean {
  if (usageTurnTime(record) === undefined) return false;
  const meta = metaOf(record);
  return meta.agentId === helperId && meta.kind !== 'final' && meta.source !== 'provider_session_cumulative';
}

function tokensOf(totals: UsageRollupTotals): HelperEvalTokenTotals {
  const { input, cachedInput, cacheWrite, output, reasoning } = totals;
  return { input, cachedInput, cacheWrite, output, reasoning };
}

const hasFigure = (tokens: HelperEvalTokenTotals): boolean => USAGE_ROLLUP_FIGURES.some((k) => tokens[k] !== null);
const unsupported = (meta: Meta): boolean => meta.coverage === 'not_supported' || DRIVERS_WITHOUT_USAGE.has(meta.driver);

/** The earlier reading's figures as lines the rollup can add, one per model. */
function carriedLines(tokens: HelperEvalTokenTotals, usage: HelperUsageCapture): unknown[] {
  const parts: Array<Partial<HelperModelUsage> & { tokens: HelperEvalTokenTotals }> = usage.byModel ?? [{ tokens }];
  return parts.map((part, i) => ({
    ts: new Date(usage.capturedAtMs).toISOString(), ns: 'core:usage', msg: 'Usage turn',
    meta: { recordId: `carried:${i}`, provider: part.provider, model: part.model, ...part.tokens },
  }));
}

function modelsOf(lines: readonly unknown[]): HelperModelUsage[] | undefined {
  const rows = rollupUsage(lines, { groupBy: ['provider', 'model'] }).rows
    .map((row) => ({ provider: row.provider ?? 'unknown', model: row.model ?? 'unknown', tokens: tokensOf(row) }))
    .filter((row) => hasFigure(row.tokens));
  return rows.length > 0 && rows.length <= MAX_MODELS ? rows : undefined;
}

/** What the lines themselves leave open. */
function lineGaps(lines: readonly unknown[], totals: UsageRollupTotals): HelperUsageGap[] {
  const gaps: HelperUsageGap[] = [];
  if (totals.turnsWithoutUsage > 0) gaps.push('turns_without_usage');
  if (totals.turnsWithoutId > 0) gaps.push('repeats_unknown');
  for (const meta of lines.map(metaOf)) {
    if (!USAGE_ROLLUP_FIGURES.some((k) => typeof meta[k] === 'number')) continue;
    if (meta.completeness !== 'complete' || meta.partial === true || typeof meta.input !== 'number' || typeof meta.output !== 'number') gaps.push('figures_incomplete');
    if (meta.scope === 'main') gaps.push('subagents_excluded');
    else if (meta.scope !== 'inclusive') gaps.push('subagents_unknown');
  }
  return gaps;
}

/** Put a reading on the record. An older reading than the one it holds, or a failed one, never lowers a figure. */
export function applyHelperUsage(record: HelperLifecycleEvalRecord, reading: HelperUsageReading): void {
  const run = record.execution;
  const earlier = run.usage;
  // It began before the one already here, so it may have missed what that one saw.
  const older = !!earlier && (earlier.startedAtMs ?? earlier.capturedAtMs) > reading.startedAtMs;
  if (!reading.records) {
    if (older) return;
    run.usage = {
      ...(earlier ?? { capturedAtMs: reading.finishedAtMs, lines: 0 }),
      gaps: [...new Set<HelperUsageGap>([...(earlier?.gaps ?? []), 'read_failed'])],
    };
    if (run.tokenCoverage === 'complete') run.tokenCoverage = 'partial';
    return;
  }
  const own = reading.records.filter((r) => isOwnTurn(r, record.helperId));
  if (older && rollupUsage(own).totals.turns <= earlier.lines) return;
  const at = (r: unknown): number => usageTurnTime(r) ?? 0;
  // The store no longer holds all the last reading counted: its folder was cleared, or a day aged out.
  const lost = !!earlier && rollupUsage(own.filter((r) => at(r) <= earlier.capturedAtMs)).totals.turns < earlier.lines;
  const lines = lost ? own.filter((r) => at(r) > earlier.capturedAtMs) : own;
  const { totals } = rollupUsage(lines);
  const added = lost ? [...carriedLines(run.tokens, earlier), ...lines] : lines;
  const count = totals.turns + (lost ? earlier.lines : 0);

  const gaps = new Set<HelperUsageGap>([...(reading.gaps ?? []), ...lineGaps(lines, totals)]);
  if (lost) {
    gaps.add('history_lost');
    for (const gap of earlier.gaps) if (!['read_failed', 'not_disposed', 'run_missing', 'no_turns'].includes(gap)) gaps.add(gap);
  }
  // A living helper can still use more, and so can one disposed while this was being read.
  if (run.disposedAtMs === null || reading.startedAtMs < run.disposedAtMs) gaps.add('not_disposed');
  if (count === 0) gaps.add('no_turns');
  if (run.turnCutOff) gaps.add('turn_cut_off');
  // Each start should have left a run's line or a chat session. A resumed chat keeps its session's id, so a
  // woken helper usually falls short here with nothing missing; more than there were starts can hide a missing one.
  const starts = new Set(lines.map((r) => metaOf(r).sessionId));
  if (count > 0 && !lost && (starts.has(undefined) || starts.size !== run.runCount)) gaps.add('run_missing');
  // A run's line doesn't say how many turns it had.
  const runs = lines.filter((r) => metaOf(r).kind === 'run').length;
  const turnsKnown = count > 0 && runs === 0 && !(lost && run.turns === null);
  const turnsWithoutUsage = totals.turnsWithoutUsage + (lost ? run.turnsWithoutUsage ?? 0 : 0);
  const noneSupported = count > 0 && lines.every((r) => unsupported(metaOf(r))) && (!lost || run.tokenCoverage === 'not_supported');
  const byModel = modelsOf(added);

  run.turns = turnsKnown ? count : null;
  run.turnsWithoutUsage = turnsKnown ? turnsWithoutUsage : null;
  run.tokens = tokensOf(rollupUsage(added).totals);
  if (hasFigure(run.tokens)) run.tokenCoverage = gaps.size === 0 ? 'complete' : 'partial';
  else run.tokenCoverage = noneSupported ? 'not_supported' : 'none';
  run.usage = {
    // Never before a line it counted, should the clock have been set back.
    capturedAtMs: lines.reduce<number>((latest, r) => Math.max(latest, at(r)), reading.finishedAtMs),
    startedAtMs: reading.startedAtMs, lines: count, gaps: [...gaps], ...(byModel && { byModel }),
  };
}
