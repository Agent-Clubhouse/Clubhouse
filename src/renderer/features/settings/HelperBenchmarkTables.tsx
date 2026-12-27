/** The helper chart's numbers as tables: the points it plots, and every benchmarked model and effort. */
import { useState } from 'react';
import type { LandscapePoint, ParetoPoint, ParetoView, ProviderLandscape } from '../../../shared/helper-benchmarks';
import { AUTO_LEVELS, type AutoLevel } from '../../../shared/helper-routing';
import { textRole } from '../../components/typography';
import { Button } from '../../components/Button';
import type { JumpToPreset } from './HelperParetoChart';
import { settingsHelp, settingsInput } from './SettingsLayout';
import { providerName } from './helper-auto-pick';
import {
  availabilityText, choiceName, coverageText, entryName, formatCost, formatSuccess, pointKey, pointName, standingText, TIERS, UNAVAILABLE,
} from './helper-chart-text';

export function PointModel({ point, resolvedModel }: { point: ParetoPoint; resolvedModel?: string }) {
  const show = (model: string | null, effort: string | null) => (model ? choiceName(model, effort) : UNAVAILABLE);
  return (
    <div className="break-words">
      <div>Saved: {point.savedModel ? show(point.savedModel, point.savedEffort) : 'No override'}</div>
      <div>Effective: {show(resolvedModel ? `${point.effectiveModel} (${resolvedModel})` : point.effectiveModel, point.effectiveEffort)}</div>
      {point.follows && <div>Follows {TIERS[point.follows]}</div>}
      {point.pending && <div className="text-ctp-blue">Pending preview</div>}
      {point.stale && <div className="text-ctp-yellow">Stale fallback</div>}
    </div>
  );
}

export function PointWarnings({ warnings }: { warnings: readonly string[] }) {
  if (!warnings.length) return null;
  return <ul className="text-ctp-yellow">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>;
}

export type DataRow = {
  point: ParetoPoint;
  coverage: ParetoView['providers'][number]['coverage'];
  provenance: string;
  warnings: string[];
  resolvedModel?: string;
};
type SortValue = string | number | null;
const dataColumns = (metricLabel: string): ReadonlyArray<{ label: string; value: (row: DataRow) => SortValue }> => [
  { label: 'Provider', value: ({ point }) => providerName(point.provider) },
  { label: 'Tier', value: ({ point }) => AUTO_LEVELS.indexOf(point.tier) },
  { label: 'Model & Effort', value: ({ point }) => point.effectiveModel === null ? null : `${point.effectiveModel} ${point.effectiveEffort ?? ''}` },
  { label: metricLabel, value: ({ point }) => point.match.entry?.successRatePct ?? null },
  { label: 'Approx. Cost/Task', value: ({ point }) => point.match.entry?.costUsdPerTask ?? null },
  { label: 'Provenance', value: (row) => row.provenance },
  { label: 'Coverage & Warnings', value: ({ coverage }) => coverage.plottable },
];

export function BenchmarkTable({ id, rows, metricLabel, caption, onInspect, jump }: {
  id: string;
  metricLabel: string;
  rows: DataRow[];
  caption: string;
  onInspect: (point: ParetoPoint, trigger: HTMLButtonElement) => void;
  jump: (point: ParetoPoint) => JumpToPreset | undefined;
}) {
  const [sort, setSort] = useState<{ column: number; descending: boolean }>();
  const columns = dataColumns(metricLabel);
  const sorted = sort ? [...rows].sort((a, b) => {
    const value = columns[sort.column].value;
    const left = value(a);
    const right = value(b);
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const comparison = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right));
    return sort.descending ? -comparison : comparison;
  }) : rows;
  return (
    <div className="overflow-x-auto">
      <table id={id} className={`w-full min-w-[720px] border-collapse text-left ${textRole.compact}`}>
        <caption className="py-2 text-left text-ctp-subtext0">{caption}</caption>
        <thead className="bg-surface-0">
          <tr>
            {columns.map(({ label }, column) => (
              <th key={label} scope="col" aria-sort={sort?.column === column ? sort.descending ? 'descending' : 'ascending' : 'none'}>
                <button
                  type="button" className="focus-ring px-2 py-1.5 text-left"
                  onClick={() => setSort((previous) => ({ column, descending: previous?.column === column && !previous.descending }))}
                >
                  {label}{sort?.column === column && <span aria-hidden="true"> {sort.descending ? '↓' : '↑'}</span>}
                </button>
              </th>
            ))}
            <th scope="col" className="px-2">Actions</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map(({ point, coverage, provenance: source, warnings, resolvedModel }) => {
            const goTo = jump(point);
            return (
              <tr key={pointKey(point)} data-testid={`helper-pareto-row-${point.provider}-${point.tier}`}
                className="border-t border-surface-1 align-top [&>td]:px-2 [&>td]:py-1.5 [&>th]:px-2 [&>th]:py-1.5">
                <td>{providerName(point.provider)}</td>
                <th scope="row">{TIERS[point.tier]}</th>
                <td><PointModel point={point} resolvedModel={resolvedModel} /></td>
                <td>{formatSuccess(point.match.entry)}</td>
                <td>{formatCost(point.match.entry?.costUsdPerTask)}</td>
                <td>{source}</td>
                <td><div>{coverageText(coverage)}</div><PointWarnings warnings={warnings} /></td>
                <td>
                  <Button kind="quiet" aria-label={`Inspect ${pointName(point)}`} onClick={(event) => onInspect(point, event.currentTarget)}>Inspect</Button>
                  {goTo && <Button kind="quiet" aria-label={`Go to preset: ${pointName(point)}`} onClick={() => goTo(point.provider, point.tier)}>Go to preset</Button>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const LANDSCAPE_COLUMNS = (metricLabel: string) => ['Provider', 'Model', 'Effort', metricLabel, 'Approx. Cost/Task', 'Standing', 'Presets', 'Availability'];
export const ALL_PROVIDERS = '';

/** Lets each table row be saved for `tier`. It covers results the plot can't place, too. */
interface RowAssignment {
  tier: AutoLevel;
  state: (point: LandscapePoint) => 'assignable' | 'current' | 'unavailable';
  disabled: boolean;
  onAssign: (point: LandscapePoint) => void;
}

/** One button before and after saving, never natively disabled, so keyboard focus stays on the row. */
function AssignButton({ point, assign: { tier, state, disabled, onAssign } }: {
  point: LandscapePoint;
  assign: RowAssignment;
}) {
  const status = state(point);
  if (status === 'unavailable') return <span className="text-ctp-subtext0">Can’t be assigned</span>;
  const current = status === 'current';
  const inert = current || disabled;
  return (
    <Button aria-disabled={inert || undefined} className={inert ? 'opacity-50' : ''}
      aria-label={current ? `${TIERS[tier]} uses ${entryName(point.entry)} now` : `Use ${entryName(point.entry)} for ${TIERS[tier]}`}
      onClick={() => { if (!inert) onAssign(point); }}>
      {current ? 'In use' : `Use for ${TIERS[tier]}`}
    </Button>
  );
}

/** Every benchmarked model and effort as text, for anyone not using the plot. */
export function LandscapeTable({ id, landscape, metricLabel, benchmarkName, use, assign }: {
  id: string;
  landscape: readonly ProviderLandscape[];
  metricLabel: string;
  benchmarkName: string;
  use: (point: LandscapePoint) => string | null;
  assign?: RowAssignment;
}) {
  const [filter, setFilter] = useState(ALL_PROVIDERS);
  // A filter for a CLI that was hidden since shows every visible one.
  const chosen = landscape.some(({ provider }) => provider === filter) ? filter : ALL_PROVIDERS;
  const shown = landscape.filter(({ provider }) => chosen === ALL_PROVIDERS || provider === chosen);
  const rows = shown.flatMap(({ points }) => points);
  const missing = shown.filter(({ points }) => !points.length).map(({ provider }) => providerName(provider));
  return (
    <div id={id} className="space-y-2">
      {landscape.length > 1 && <label className="flex items-center gap-2">
        Show results for
        <select className={settingsInput} value={chosen} onChange={(event) => setFilter(event.currentTarget.value)}>
          <option value={ALL_PROVIDERS}>All visible CLIs</option>
          {landscape.map(({ provider }) => <option key={provider} value={provider}>{providerName(provider)}</option>)}
        </select>
      </label>}
      {missing.length > 0 && <p className={settingsHelp}>No results in this benchmark: {missing.join(', ')}.</p>}
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className={`w-full min-w-[720px] border-collapse text-left ${textRole.compact}`}>
            <caption className="py-2 text-left text-ctp-subtext0">All benchmarked models · {benchmarkName} · Cheapest first for each CLI</caption>
            <thead className="bg-surface-0">
              <tr>{LANDSCAPE_COLUMNS(metricLabel).map((label) => <th key={label} scope="col" className="px-2 py-1.5">{label}</th>)}
                {assign && <th scope="col" className="px-2 py-1.5">Assign</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((point) => (
                <tr key={point.key} data-testid="helper-pareto-landscape-row" data-provider={point.provider} data-standing={point.standing}
                  className="border-t border-surface-1 align-top [&>td]:px-2 [&>td]:py-1.5 [&>th]:px-2 [&>th]:py-1.5">
                  <td>{providerName(point.provider)}</td>
                  <th scope="row">{point.entry.canonicalModelId}</th>
                  <td>{point.entry.effort}</td>
                  <td>{formatSuccess(point.entry)}</td>
                  <td>{formatCost(point.entry.costUsdPerTask)}</td>
                  <td>{standingText(point, metricLabel)}</td>
                  <td>{use(point) ?? 'Not used'}</td>
                  <td>{availabilityText(point)}</td>
                  {assign && <td><AssignButton point={point} assign={assign} /></td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
