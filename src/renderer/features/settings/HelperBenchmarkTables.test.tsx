import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type {
  BenchmarkEntry,
  LandscapePoint,
  ParetoCoverage,
  ParetoPoint,
  PlottableEntry,
  ProviderLandscape,
} from '../../../shared/helper-benchmarks';
import type { AutoLevel } from '../../../shared/helper-routing';
import {
  ALL_PROVIDERS,
  BenchmarkTable,
  type DataRow,
  LandscapeTable,
  PointModel,
  PointWarnings,
} from './HelperBenchmarkTables';

function makeEntry(
  provider: BenchmarkEntry['provider'],
  canonicalModelId: string,
  costUsdPerTask: number | null,
  successRatePct: number | null,
  over: Partial<BenchmarkEntry> = {},
): BenchmarkEntry {
  return {
    provider,
    canonicalModelId,
    aliases: [],
    modelFamily: canonicalModelId.replace(/-\d.*$/, ''),
    modelVersion: '1.0',
    effort: 'high',
    isDefaultEffort: false,
    harness: 'Shared harness',
    successRatePct,
    uncertaintyPct: null,
    costUsdPerTask,
    costBasis: costUsdPerTask === null ? 'unavailable' : 'measured-api-equivalent',
    sourceUrl: 'https://example.test/bench',
    notes: '',
    ...over,
  };
}

function makePlottable(
  provider: BenchmarkEntry['provider'],
  canonicalModelId: string,
  costUsdPerTask: number,
  successRatePct: number,
  over: Partial<BenchmarkEntry> = {},
): PlottableEntry {
  return {
    ...makeEntry(provider, canonicalModelId, costUsdPerTask, successRatePct, over),
    costUsdPerTask,
    successRatePct,
  };
}

function makePoint(over: Partial<ParetoPoint> = {}): ParetoPoint {
  const entry = makePlottable('claude-code', 'claude-sonnet-5.5', 1.5, 62.5);
  return {
    provider: 'claude-code',
    tier: 'medium',
    follows: null,
    stale: false,
    effectiveModel: 'claude-sonnet-5.5',
    effectiveEffort: 'high',
    savedModel: null,
    savedEffort: null,
    pending: false,
    match: { kind: 'exact', entry, plottable: true },
    plottable: true,
    ...over,
  };
}

function makeCoverage(over: Partial<ParetoCoverage> = {}): ParetoCoverage {
  return {
    plottable: 3,
    total: 5,
    exact: 2,
    alias: 1,
    effortDefault: 0,
    unbenchmarked: 2,
    ...over,
  };
}

function makeRow(over: Partial<DataRow> = {}): DataRow {
  return {
    point: makePoint(),
    coverage: makeCoverage(),
    provenance: 'Exact',
    warnings: [],
    ...over,
  };
}

afterEach(() => {
  cleanup();
});

describe('PointModel', () => {
  it('renders saved override, resolved effective model, effort fallback, and status badges', () => {
    const { rerender } = render(
      <PointModel
        point={makePoint({
          savedModel: null,
          savedEffort: null,
          effectiveModel: 'sonnet',
          effectiveEffort: null,
          follows: 'easy',
          pending: true,
          stale: true,
        })}
        resolvedModel="claude-sonnet-5.5"
      />,
    );

    expect(screen.getByText('Saved: No override')).toBeInTheDocument();
    expect(screen.getByText('Effective: sonnet (claude-sonnet-5.5) · CLI default effort')).toBeInTheDocument();
    expect(screen.getByText('Follows Easy')).toBeInTheDocument();
    expect(screen.getByText('Pending preview')).toBeInTheDocument();
    expect(screen.getByText('Stale fallback')).toBeInTheDocument();

    rerender(
      <PointModel
        point={makePoint({
          savedModel: 'claude-opus-5.5',
          savedEffort: 'max',
          effectiveModel: null,
          effectiveEffort: null,
          follows: null,
          pending: false,
          stale: false,
        })}
      />,
    );

    expect(screen.getByText('Saved: claude-opus-5.5 · max')).toBeInTheDocument();
    expect(screen.getByText('Effective: Unavailable')).toBeInTheDocument();
    expect(screen.queryByText(/Follows/)).toBeNull();
    expect(screen.queryByText('Pending preview')).toBeNull();
    expect(screen.queryByText('Stale fallback')).toBeNull();
  });
});

describe('PointWarnings', () => {
  it('returns null when warnings are empty and renders a list otherwise', () => {
    const { container, rerender } = render(<PointWarnings warnings={[]} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<PointWarnings warnings={['Higher cost; no gain.', 'Strictly dominated.']} />);
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Higher cost; no gain.', 'Strictly dominated.']);
  });
});

describe('BenchmarkTable', () => {
  it('renders empty rows cleanly without NaN or undefined', () => {
    render(
      <BenchmarkTable
        id="empty-bench"
        metricLabel="Rubric score"
        caption="No benchmark rows"
        rows={[]}
        onInspect={vi.fn()}
        jump={() => undefined}
      />,
    );

    const table = screen.getByRole('table', { name: 'No benchmark rows' });
    expect(within(table).getAllByRole('row')).toHaveLength(1); // header row only
    expect(table.textContent).not.toContain('NaN');
    expect(table.textContent).not.toContain('undefined');
  });

  it('renders metrics, uncertainty, tiny/zero/missing costs, warnings, and action callbacks', () => {
    const onInspect = vi.fn();
    const goTo = vi.fn();

    const rows: DataRow[] = [
      makeRow({
        point: makePoint({
          provider: 'claude-code',
          tier: 'easy',
          effectiveModel: 'claude-haiku-5.5',
          effectiveEffort: 'low',
          match: {
            kind: 'exact',
            entry: makePlottable('claude-code', 'claude-haiku-5.5', 0.000005, 42.5, { effort: 'low', uncertaintyPct: 1.5 }),
            plottable: true,
          },
        }),
        provenance: 'Exact',
        warnings: ['Sample warning'],
      }),
      makeRow({
        point: makePoint({
          provider: 'codex-cli',
          tier: 'hard',
          effectiveModel: null,
          effectiveEffort: null,
          match: { kind: 'unbenchmarked', reason: 'no_effective_model', entry: null, plottable: false },
          plottable: false,
        }),
        coverage: makeCoverage({ plottable: 0, exact: 0, alias: 0, unbenchmarked: 5 }),
        provenance: 'Unbenchmarked · No effective model is available for this tier',
      }),
    ];

    render(
      <BenchmarkTable
        id="bench-table"
        metricLabel="Rubric score"
        caption="FrontierCode 2.0"
        rows={rows}
        onInspect={onInspect}
        jump={(pt) => (pt.tier === 'easy' ? goTo : undefined)}
      />,
    );

    const easyRow = screen.getByTestId('helper-pareto-row-claude-code-easy');
    expect(easyRow).toHaveTextContent('Claude Code');
    expect(easyRow).toHaveTextContent('Easy');
    expect(easyRow).toHaveTextContent('42.5% ± 1.5 pp');
    expect(easyRow).toHaveTextContent('$5.00e-6');
    expect(easyRow).toHaveTextContent('Sample warning');

    const hardRow = screen.getByTestId('helper-pareto-row-codex-cli-hard');
    expect(hardRow).toHaveTextContent('Codex');
    expect(hardRow).toHaveTextContent('Hard');
    expect(within(hardRow).getAllByText('Unavailable')).toHaveLength(2);
    expect(hardRow).toHaveTextContent('Effective: Unavailable');
    expect(hardRow.textContent).not.toContain('NaN');
    expect(hardRow.textContent).not.toContain('undefined');

    // Inspect passes the exact point and trigger button.
    const inspectBtn = within(easyRow).getByRole('button', { name: 'Inspect Claude Code Easy' });
    fireEvent.click(inspectBtn);
    expect(onInspect).toHaveBeenCalledWith(rows[0].point, inspectBtn);

    // Go to preset renders only when jump(point) returns a callback.
    fireEvent.click(within(easyRow).getByRole('button', { name: 'Go to preset: Claude Code Easy' }));
    expect(goTo).toHaveBeenCalledWith('claude-code', 'easy');
    expect(within(hardRow).queryByRole('button', { name: /Go to preset/ })).toBeNull();
  });

  it('sorts numeric and string columns ascending/descending and keeps null values last in both directions', () => {
    const rowHigh = makeRow({
      point: makePoint({
        provider: 'codex-cli',
        tier: 'maximum',
        effectiveModel: 'gpt-6.2-sol',
        effectiveEffort: 'max',
        match: { kind: 'exact', entry: makePlottable('codex-cli', 'gpt-6.2-sol', 10, 80, { effort: 'max' }), plottable: true },
      }),
      coverage: makeCoverage({ plottable: 5 }),
      provenance: 'Exact',
    });
    const rowLow = makeRow({
      point: makePoint({
        provider: 'claude-code',
        tier: 'minimum',
        effectiveModel: 'claude-haiku-5.5',
        effectiveEffort: 'low',
        match: { kind: 'alias', entry: makePlottable('claude-code', 'claude-haiku-5.5', 2, 30, { effort: 'low' }), plottable: true },
      }),
      coverage: makeCoverage({ plottable: 2 }),
      provenance: 'Alias',
    });
    const rowMissing = makeRow({
      point: makePoint({
        provider: 'antigravity-cli',
        tier: 'easy',
        effectiveModel: null,
        effectiveEffort: null,
        match: { kind: 'unbenchmarked', reason: 'no_effective_model', entry: null, plottable: false },
        plottable: false,
      }),
      coverage: makeCoverage({ plottable: 1 }),
      provenance: 'Unbenchmarked',
    });

    render(
      <BenchmarkTable
        id="sort-bench"
        metricLabel="Resolution rate"
        caption="Sortable"
        rows={[rowHigh, rowMissing, rowLow]}
        onInspect={vi.fn()}
        jump={() => undefined}
      />,
    );

    const table = screen.getByRole('table');
    const rowIds = () => within(table).getAllByRole('row').slice(1).map((tr) => tr.dataset.testid);
    const clickHeader = (name: string) => {
      const th = within(table).getByRole('columnheader', { name });
      fireEvent.click(within(th).getByRole('button'));
      return th;
    };

    // Numeric cost sort: 2 < 10 (not string '10' < '2'), and null stays last both asc and desc.
    const costTh = clickHeader('Approx. Cost/Task');
    expect(costTh).toHaveAttribute('aria-sort', 'ascending');
    expect(rowIds()).toEqual([
      'helper-pareto-row-claude-code-minimum',
      'helper-pareto-row-codex-cli-maximum',
      'helper-pareto-row-antigravity-cli-easy',
    ]);

    clickHeader('Approx. Cost/Task');
    expect(costTh).toHaveAttribute('aria-sort', 'descending');
    expect(rowIds()).toEqual([
      'helper-pareto-row-codex-cli-maximum',
      'helper-pareto-row-claude-code-minimum',
      'helper-pareto-row-antigravity-cli-easy',
    ]);

    // Switching to Tier resets Approx. Cost/Task to aria-sort="none" and orders by AUTO_LEVELS index.
    const tierTh = clickHeader('Tier');
    expect(costTh).toHaveAttribute('aria-sort', 'none');
    expect(tierTh).toHaveAttribute('aria-sort', 'ascending');
    expect(rowIds()).toEqual([
      'helper-pareto-row-claude-code-minimum',
      'helper-pareto-row-antigravity-cli-easy',
      'helper-pareto-row-codex-cli-maximum',
    ]);

    // String sort on Model & Effort also keeps null effectiveModel last in both directions.
    const modelTh = clickHeader('Model & Effort');
    expect(modelTh).toHaveAttribute('aria-sort', 'ascending');
    expect(rowIds()).toEqual([
      'helper-pareto-row-claude-code-minimum',
      'helper-pareto-row-codex-cli-maximum',
      'helper-pareto-row-antigravity-cli-easy',
    ]);
    clickHeader('Model & Effort');
    expect(modelTh).toHaveAttribute('aria-sort', 'descending');
    expect(rowIds()).toEqual([
      'helper-pareto-row-codex-cli-maximum',
      'helper-pareto-row-claude-code-minimum',
      'helper-pareto-row-antigravity-cli-easy',
    ]);
  });
});

describe('LandscapeTable', () => {
  const best = makePlottable('claude-code', 'claude-sonnet-5.5', 1.0, 60, { effort: 'medium' });

  function makeLandscapePoint(over: Partial<LandscapePoint> = {}): LandscapePoint {
    return {
      key: 'k-1',
      provider: 'claude-code',
      entry: best,
      standing: 'frontier',
      betterOption: null,
      available: true,
      ...over,
    };
  }

  it('hides the provider filter for a single provider and displays all standing and availability texts cleanly', () => {
    const points: LandscapePoint[] = [
      makeLandscapePoint({ key: 'p1', standing: 'frontier', available: true }),
      makeLandscapePoint({
        key: 'p2',
        entry: makeEntry('claude-code', 'claude-opus-5.5', 4.0, 55, { effort: 'high' }),
        standing: 'dominated',
        betterOption: best,
        available: false,
      }),
      makeLandscapePoint({
        key: 'p3',
        entry: makeEntry('claude-code', 'claude-sonnet-5.5', 2.0, 60, { effort: 'high' }),
        standing: 'flat',
        betterOption: best,
        available: null,
      }),
      makeLandscapePoint({
        key: 'p4',
        entry: makeEntry('claude-code', 'claude-sonnet-5.5', 3.0, 50, { effort: 'max' }),
        standing: 'backward-bending',
        betterOption: best,
        available: true,
      }),
      makeLandscapePoint({
        key: 'p5',
        entry: makeEntry('claude-code', 'claude-haiku-5.5', null, null, { effort: 'low' }),
        standing: 'incomplete',
        betterOption: null,
        available: null,
      }),
    ];

    render(
      <LandscapeTable
        id="single-landscape"
        landscape={[{ provider: 'claude-code', points, frontier: [best] }]}
        metricLabel="Rubric score"
        benchmarkName="FrontierCode 2.0"
        use={(pt) => (pt.key === 'p1' ? 'Medium' : null)}
      />,
    );

    expect(screen.queryByRole('combobox', { name: 'Show results for' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Assign' })).toBeNull();

    const rows = screen.getAllByTestId('helper-pareto-landscape-row');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent('On the Pareto frontier');
    expect(rows[0]).toHaveTextContent('Medium');
    expect(rows[0]).toHaveTextContent('In the CLI’s model list');

    expect(rows[1]).toHaveTextContent('Dominated by claude-sonnet-5.5 · medium');
    expect(rows[1]).toHaveTextContent('Not used');
    expect(rows[1]).toHaveTextContent('Not in the CLI’s model list');

    expect(rows[2]).toHaveTextContent('Costs more than claude-sonnet-5.5 · medium for the same rubric score');
    expect(rows[2]).toHaveTextContent('Model list not checked');

    expect(rows[3]).toHaveTextContent('Costs more than claude-sonnet-5.5 · medium for a lower rubric score');

    expect(rows[4]).toHaveTextContent('No known rubric score or cost');
    expect(within(rows[4]).getAllByText('Unavailable')).toHaveLength(2);
    expect(rows[4].textContent).not.toContain('NaN');
    expect(rows[4].textContent).not.toContain('undefined');
  });

  it('filters multi-provider landscapes, notes providers without results, and falls back when a filtered CLI disappears', () => {
    const claudePt = makeLandscapePoint({ key: 'c1', provider: 'claude-code' });
    const codexPt = makeLandscapePoint({
      key: 'x1',
      provider: 'codex-cli',
      entry: makePlottable('codex-cli', 'gpt-6.2-sol', 2.0, 65),
    });
    const fullLandscape: ProviderLandscape[] = [
      { provider: 'claude-code', points: [claudePt], frontier: [best] },
      { provider: 'codex-cli', points: [codexPt], frontier: [codexPt.entry as PlottableEntry] },
      { provider: 'copilot-cli', points: [], frontier: [] },
    ];

    const { rerender } = render(
      <LandscapeTable
        id="multi-landscape"
        landscape={fullLandscape}
        metricLabel="Rubric score"
        benchmarkName="FrontierCode 2.0"
        use={() => null}
      />,
    );

    const select = screen.getByRole('combobox', { name: 'Show results for' }) as HTMLSelectElement;
    expect(select.value).toBe(ALL_PROVIDERS);
    expect(screen.getAllByTestId('helper-pareto-landscape-row')).toHaveLength(2);
    expect(screen.getByText('No results in this benchmark: Copilot.')).toBeVisible();

    // Filter to copilot-cli -> no table rendered, only the missing-results message.
    fireEvent.change(select, { target: { value: 'copilot-cli' } });
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('No results in this benchmark: Copilot.')).toBeVisible();

    // Filter to codex-cli -> only codex row, no missing message.
    fireEvent.change(select, { target: { value: 'codex-cli' } });
    expect(screen.getAllByTestId('helper-pareto-landscape-row')).toHaveLength(1);
    expect(screen.queryByText(/No results in this benchmark/)).toBeNull();

    // Remove codex-cli from landscape -> falls back to All visible CLIs.
    rerender(
      <LandscapeTable
        id="multi-landscape"
        landscape={[fullLandscape[0], fullLandscape[2]]}
        metricLabel="Rubric score"
        benchmarkName="FrontierCode 2.0"
        use={() => null}
      />,
    );
    expect((screen.getByRole('combobox', { name: 'Show results for' }) as HTMLSelectElement).value).toBe(ALL_PROVIDERS);
    expect(screen.getAllByTestId('helper-pareto-landscape-row')).toHaveLength(1);
    expect(screen.getByText('No results in this benchmark: Copilot.')).toBeVisible();
  });

  it('handles row assignment states (assignable, current, unavailable, and disabled) while keeping buttons focusable', () => {
    const onAssign = vi.fn();
    const pAssignable = makeLandscapePoint({ key: 'a', entry: makePlottable('claude-code', 'claude-sonnet-5.5', 1, 60) });
    const pCurrent = makeLandscapePoint({ key: 'b', entry: makePlottable('claude-code', 'claude-opus-5.5', 4, 72) });
    const pUnavailable = makeLandscapePoint({ key: 'c', entry: makeEntry('claude-code', 'claude-haiku-5.5', null, null) });
    const landscape: ProviderLandscape[] = [
      { provider: 'claude-code', points: [pAssignable, pCurrent, pUnavailable], frontier: [] },
    ];
    const stateMap: Record<string, 'assignable' | 'current' | 'unavailable'> = {
      a: 'assignable',
      b: 'current',
      c: 'unavailable',
    };
    const tier: AutoLevel = 'hard';

    const { rerender } = render(
      <LandscapeTable
        id="assign-landscape"
        landscape={landscape}
        metricLabel="Rubric score"
        benchmarkName="FrontierCode 2.0"
        use={() => null}
        assign={{ tier, state: (pt) => stateMap[pt.key], disabled: false, onAssign }}
      />,
    );

    expect(screen.getByRole('columnheader', { name: 'Assign' })).toBeInTheDocument();

    const useBtn = screen.getByRole('button', { name: 'Use claude-sonnet-5.5 · high for Hard' });
    expect(useBtn).not.toHaveAttribute('aria-disabled');
    fireEvent.click(useBtn);
    expect(onAssign).toHaveBeenCalledWith(pAssignable);

    const inUseBtn = screen.getByRole('button', { name: 'Hard uses claude-opus-5.5 · high now' });
    expect(inUseBtn).toHaveTextContent('In use');
    expect(inUseBtn).toHaveAttribute('aria-disabled', 'true');
    expect(inUseBtn).not.toBeDisabled();
    fireEvent.click(inUseBtn);
    expect(onAssign).toHaveBeenCalledTimes(1);

    expect(screen.getByText('Can’t be assigned')).toBeInTheDocument();

    // When disabled=true, assignable button becomes aria-disabled and ignores clicks.
    rerender(
      <LandscapeTable
        id="assign-landscape"
        landscape={landscape}
        metricLabel="Rubric score"
        benchmarkName="FrontierCode 2.0"
        use={() => null}
        assign={{ tier, state: (pt) => stateMap[pt.key], disabled: true, onAssign }}
      />,
    );
    const disabledUseBtn = screen.getByRole('button', { name: 'Use claude-sonnet-5.5 · high for Hard' });
    expect(disabledUseBtn).toHaveAttribute('aria-disabled', 'true');
    expect(disabledUseBtn).not.toBeDisabled();
    fireEvent.click(disabledUseBtn);
    expect(onAssign).toHaveBeenCalledTimes(1);
  });
});
