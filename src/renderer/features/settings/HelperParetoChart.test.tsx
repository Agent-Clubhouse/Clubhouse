import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_BENCHMARK_CATALOG, type BenchmarkCatalog, type BenchmarkEntry,
} from '../../../shared/helper-benchmarks';
import { type AutoLevel, type PresetCellView, type ProviderRoutingView } from '../../../shared/helper-routing';
import { HelperParetoChart } from './HelperParetoChart';

type Eligible = Extract<ProviderRoutingView, { autoEligible: true }>;
type Providers = Array<[string, ProviderRoutingView]>;

const CATALOG = BUNDLED_BENCHMARK_CATALOG;

const preset = (model: string, effort: string | null = 'high', extra: Partial<PresetCellView> = {}): PresetCellView => ({
  effective: { model, effort }, builtin: { model, effort }, custom: null, state: 'valid', source: 'builtin', editable: true, ...extra,
});
const empty = preset('missing', null, { effective: null });

function provider(cells: Partial<Eligible['cells']>, extra: Partial<Eligible> = {}): Eligible {
  return {
    autoEligible: true, autoCandidate: true,
    choices: { models: [], asOf: null, source: 'live' },
    quota: { state: 'unknown', source: 'none', asOf: null },
    cells: { minimum: empty, easy: empty, medium: empty, hard: empty, maximum: empty, ...cells },
    ...extra,
  };
}

function run(providerId: BenchmarkEntry['provider'], model: string, cost: number | null, success: number | null, extra: Partial<BenchmarkEntry> = {}): BenchmarkEntry {
  return {
    provider: providerId, canonicalModelId: model, aliases: [], modelFamily: model.replace(/-\d.*$/, ''),
    modelVersion: model.match(/\d.*$/)?.[0] ?? '1', effort: 'high', isDefaultEffort: false,
    costUsdPerTask: cost, successRatePct: success, uncertaintyPct: null, notes: '',
    costBasis: cost === null ? 'unavailable' : 'measured-api-equivalent',
    sourceUrl: 'https://example.test/results', harness: 'Shared test harness', ...extra,
  };
}

function catalog(...entries: BenchmarkEntry[]): BenchmarkCatalog {
  return { ...CATALOG, benchmarks: [{ ...CATALOG.benchmarks[0], name: 'Test benchmark', version: '1.0', harnessSummary: 'Shared test harness', entries }] };
}

/** The chart on a page that keeps its benchmark and its tuned CLI, as both settings pages do. */
function Chart(props: Omit<ComponentProps<typeof HelperParetoChart>, 'benchmarkId' | 'onBenchmarkChange' | 'onFocusProviderChange'>) {
  const [benchmarkId, setBenchmarkId] = useState((props.catalog ?? CATALOG).benchmarks[0].id);
  const [focusProvider, setFocusProvider] = useState<string>();
  return <HelperParetoChart {...props} benchmarkId={benchmarkId} onBenchmarkChange={setBenchmarkId}
    focusProvider={focusProvider} onFocusProviderChange={setFocusProvider} />;
}

const claude = 'claude-code';
const codex = 'codex-cli';
const opus = 'claude-opus-5.5';
const sonnet = 'claude-sonnet-5.5';
const gpt = 'gpt-6.2-sol';

function showData() {
  fireEvent.click(screen.getByRole('button', { name: 'Show data' }));
  return screen.getByRole('table');
}

function row(providerId: string, tier: AutoLevel) {
  return screen.getByTestId(`helper-pareto-row-${providerId}-${tier}`);
}

function plottedPoint(name: RegExp) {
  return within(screen.getByRole('region', { name: 'Helper preset Pareto plot' })).getByRole('button', { name });
}

const tab = (name: string) => screen.getByRole('tab', { name });
const tune = (name: string) => fireEvent.click(tab(name));
const compare = () => fireEvent.click(screen.getByRole('button', { name: 'Compare providers' }));

function inspection() {
  return screen.getByRole('region', { name: /^Preset inspection/ });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('HelperParetoChart (#6101)', () => {
  it('shows bundled metadata and only bundled choices, and switches datasets and scales', () => {
    render(<Chart providers={[[codex, provider({ medium: preset(gpt, 'medium') })]]} />);
    const select = screen.getByRole('combobox', { name: 'Benchmark' });
    const first = CATALOG.benchmarks[0];
    expect(select).toHaveValue(first.id);
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(CATALOG.benchmarks.map(({ name, version }) => `${name} ${version}`));
    expect(screen.getByText(new RegExp(`${first.taskCount} tasks · Snapshot ${first.snapshotDate}`))).toBeVisible();
    expect(screen.getByText(/Cost methodology:.*Denominator:/)).not.toBeVisible();
    fireEvent.click(screen.getByText('About this benchmark'));
    expect(screen.getByText(/Cost methodology:.*Denominator:/)).toBeVisible();
    expect(screen.getByText(/Public benchmarks are advisory/)).toBeVisible();
    expect(screen.getByRole('link', { name: first.sources[0].label })).toHaveAttribute('rel', 'noreferrer');
    expect(screen.getByRole('link', { name: first.sources[0].label })).toHaveAttribute('target', '_blank');
    expect(plottedPoint(/^Codex Medium/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Linear' }));
    expect(screen.getByRole('button', { name: 'Linear' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Approximate USD / task (linear)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log' }));
    expect(screen.getByRole('button', { name: 'Log' })).toHaveAttribute('aria-pressed', 'true');
    // A selected view is not the page's main action.
    for (const name of ['Log', 'Linear']) expect(screen.getByRole('button', { name }).className).not.toMatch(/bg-ctp-accent/);
    fireEvent.change(select, { target: { value: 'terminal-bench-4.1' } });
    expect(select).toHaveValue('terminal-bench-4.1');
    expect(screen.getByRole('region', { name: 'Helper preset Pareto plot' })).toHaveTextContent('No visible tiers');
  });

  it('labels scores after the selected bundled benchmark', () => {
    const inputs: Providers = [
      [claude, provider({
        minimum: preset(opus, 'max'), easy: preset('claude-sonnet-5.6', 'xhigh'), medium: preset('claude-opus-5.6', 'xhigh'),
        hard: preset('claude-opus-5.6', 'max'), maximum: preset('claude-sonnet-5.6', 'max'),
      })],
      [codex, provider({ easy: preset('gpt-5.2'), medium: preset(gpt, 'medium'), hard: preset(gpt, 'max') })],
    ];
    render(<Chart providers={inputs} />);
    const chart = screen.getByTestId('helper-pareto-chart');
    const table = showData();
    compare();
    const plot = () => within(screen.getByRole('region', { name: 'Helper preset Pareto plot' }));
    const expectLabel = (label: string) => {
      expect(plot().getByText(label)).toBeInTheDocument();
      expect(within(table).getByRole('columnheader', { name: label })).toBeInTheDocument();
      expect(screen.getByTestId('helper-pareto-comparison')).toHaveTextContent(`${label} delta:`);
      expect(chart).not.toHaveTextContent(/success|pass rate/i);
    };

    expect(screen.getByText(/FrontierCode 2.0 · Rubric score \(%\) · 132 tasks · Snapshot 2026-12-21/)).toBeVisible();
    expectLabel('Rubric score');
    for (const [providerId, tier, score, cost] of [
      [claude, 'easy', '52.1%', '$1.61'], [claude, 'medium', '57.6%', '$3.12'], [claude, 'hard', '56%', '$12.68'],
      [claude, 'maximum', '52%', '$3.79'], [codex, 'medium', '38.3%', '$0.69'], [codex, 'hard', '43.8%', '$1.29'],
    ] as const) {
      expect(row(providerId, tier)).toHaveTextContent(score);
      expect(row(providerId, tier)).toHaveTextContent(cost);
    }
    expect(row(claude, 'hard')).toHaveTextContent('Higher cost; no measured rubric score gain (Medium → Hard)');
    expect(screen.getByText(/costs less or has a higher rubric score/)).toBeVisible();
    fireEvent.click(plottedPoint(/^Claude Code Medium, rubric score 57.6%/));
    expect(inspection()).toHaveTextContent('Rubric score: 57.6%');

    const select = screen.getByRole('combobox', { name: 'Benchmark' });
    fireEvent.change(select, { target: { value: 'terminal-bench-4.1' } });
    expectLabel('Resolution rate');
    fireEvent.change(select, { target: { value: 'swe-bench-verified-mini' } });
    expectLabel('Resolved rate');
  });

  it('forces linear for a true zero and restores Log when the zero-cost series is hidden', () => {
    const inputs: Providers = [[claude, provider({ easy: preset(opus) })], [codex, provider({ easy: preset(gpt) })]];
    render(<Chart providers={inputs} catalog={catalog(run(claude, opus, 0, 40), run(codex, gpt, 2, 55))} />);
    const log = screen.getByRole('button', { name: 'Log' });
    expect(log).toBeDisabled();
    expect(log).toHaveAccessibleDescription(/Zero cannot be shown/);
    expect(screen.getByRole('button', { name: 'Linear' })).toHaveAttribute('aria-pressed', 'true');
    showData();
    expect(row(claude, 'easy')).toHaveTextContent('$0.00');
    expect(row(claude, 'hard')).not.toHaveTextContent('$0.00');
    fireEvent.click(screen.getByRole('button', { name: /^Claude Code.*Coverage/ }));
    expect(log).toBeEnabled();
    expect(log).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('helper-pareto-row-claude-code-easy')).toBeNull();
  });

  it('shows fixed provider shapes, live status and coverage independently of visibility', () => {
    const inputs: Providers = [
      [claude, provider({ easy: preset(opus) }, { enabled: false, available: false })],
      [codex, provider({})],
      ['copilot-cli', provider({})],
      ['antigravity-cli', provider({}, { autoCandidate: false })],
    ];
    render(<Chart providers={inputs} catalog={catalog(run(claude, opus, 2, 40))} />);
    const legend = within(screen.getByRole('group', { name: 'Provider visibility' }));
    const buttons = legend.getAllByRole('button');
    expect(buttons.map((button) => button.dataset.shape)).toEqual(['circle', 'square', 'triangle', 'diamond']);
    expect(buttons[0]).toHaveTextContent('Claude Code · Disabled · Unavailable');
    expect(buttons[2]).toHaveTextContent('Last resort');
    expect(buttons[3]).toHaveTextContent('Excluded from Auto');
    // A CLI that is turned off starts hidden, and can still be shown.
    expect(buttons.map((button) => button.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'true', 'true']);
    expect(buttons[0]).toHaveTextContent('Coverage: 1/5 tiers');
    expect(screen.queryByRole('button', { name: /^Claude Code Easy,/ })).toBeNull();
    fireEvent.click(buttons[0]);
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true');
    expect(plottedPoint(/^Claude Code Easy/)).toHaveAttribute('data-shape', 'circle');
  });

  it('compares a large Medium gap against the visible baseline and reports missing values', () => {
    const inputs: Providers = [
      [claude, provider({ medium: preset(opus) })],
      [codex, provider({ medium: preset(gpt) })],
      ['antigravity-cli', provider({})],
    ];
    render(<Chart providers={inputs} catalog={catalog(run(claude, opus, 2, 50), run(codex, gpt, 12, 82))} />);
    expect(screen.queryByTestId('helper-pareto-comparison')).toBeNull();
    compare();
    const readout = screen.getByTestId('helper-pareto-comparison');
    expect(readout).toHaveTextContent('Medium comparison · Baseline: Claude Code');
    expect(readout).toHaveTextContent('Codex · Cost ratio: 6× · Rubric score delta: +32 pp · Same harness · Same cost basis');
    expect(readout).toHaveTextContent('Antigravity · Cost ratio: Unavailable · Rubric score delta: Unavailable');
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Easy' }));
    expect(readout).toHaveTextContent('Easy comparison');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    fireEvent.mouseLeave(screen.getByRole('button', { name: 'Easy' }));
    act(() => screen.getByRole('button', { name: 'Hard' }).focus());
    expect(readout).toHaveTextContent('Hard comparison');
    showData();
    expect(row(codex, 'medium')).toHaveTextContent('82%');
    expect(row(claude, 'medium')).toHaveTextContent('$2.00');
  });

  it.each([
    [60, 'flat'],
    [51, 'downward'],
  ] as const)('marks an expensive %s%% effort step as a %s regression', (secondScore, kind) => {
    render(<Chart providers={[[claude, provider({ easy: preset(sonnet), medium: preset(opus) })]]}
      catalog={catalog(run(claude, sonnet, 2, 60), run(claude, opus, 4, secondScore))} />);
    const segment = screen.getByTestId('helper-pareto-segment');
    expect(segment).toHaveAttribute('data-regression', kind);
    expect(segment).toHaveAttribute('stroke-dasharray', '5 3');
    expect(screen.getByText(/Dashed segments: Higher cost; no measured rubric score gain/)).toBeVisible();
    if (kind === 'downward') expect(Number(segment.getAttribute('y2'))).toBeGreaterThan(Number(segment.getAttribute('y1')));
    showData();
    expect(row(claude, 'medium')).toHaveTextContent('Higher cost; no measured rubric score gain (Easy → Medium)');
    expect(row(claude, 'medium')).toHaveTextContent('Strictly dominated on rubric score and cost by Claude Code Easy (same provider)');
  });

  it('identifies cross-provider domination while keeping undominated tradeoffs clear', () => {
    const inputs: Providers = [
      [claude, provider({ easy: preset(sonnet), medium: preset(opus) })],
      [codex, provider({ medium: preset(gpt) })],
    ];
    render(<Chart providers={inputs} catalog={catalog(run(claude, sonnet, 1, 40), run(claude, opus, 4, 72), run(codex, gpt, 5, 71))} />);
    expect(screen.getByText(/Dotted rings mark strictly dominated tiers/)).toBeVisible();
    expect(screen.queryByText(/Dashed segments/)).toBeNull();
    fireEvent.click(plottedPoint(/^Codex Medium/));
    expect(inspection()).toHaveTextContent('Strictly dominated on rubric score and cost by Claude Code Medium (cross-provider)');
    showData();
    expect(row(codex, 'medium')).toHaveTextContent('Strictly dominated on rubric score and cost by Claude Code Medium (cross-provider)');
    expect(row(claude, 'medium')).not.toHaveTextContent(/dominated|Higher cost/);
    expect(row(claude, 'easy')).not.toHaveTextContent(/dominated|Higher cost/);
  });

  it('keeps segment endpoints in tier order even when cost falls and never bridges a gap', () => {
    const inputs: Providers = [[codex, provider({
      minimum: preset('gpt-6.1-terra'), easy: preset(gpt), hard: preset('gpt-6.3-astra'),
    })]];
    render(<Chart providers={inputs}
      catalog={catalog(run(codex, 'gpt-6.1-terra', 2, 45), run(codex, gpt, 1, 35), run(codex, 'gpt-6.3-astra', 4, 82))} />);
    const segment = screen.getByTestId('helper-pareto-segment');
    expect(segment).toHaveAttribute('data-from', 'minimum');
    expect(segment).toHaveAttribute('data-to', 'easy');
    expect(segment).not.toHaveAttribute('stroke-dasharray');
    expect(Number(segment.getAttribute('x1'))).toBeGreaterThan(Number(segment.getAttribute('x2')));
  });

  it('keeps every inherited point keyboard reachable and inspects with Enter, Space or a click', () => {
    const inputs: Providers = [
      [claude, provider({ minimum: preset(sonnet, 'high', { follows: 'easy' }), easy: preset(sonnet),
        hard: preset(opus), maximum: preset(opus, 'high', { follows: 'hard' }) })],
      [codex, provider({ easy: preset(gpt) })],
    ];
    const onJump = vi.fn();
    render(<Chart providers={inputs} onJumpToPreset={onJump}
      catalog={catalog(run(claude, sonnet, 1, 45), run(claude, opus, 4, 72, { uncertaintyPct: 2 }), run(codex, gpt, 2, 60))} />);
    expect(screen.queryByRole('img')).toBeNull();
    const minimum = plottedPoint(/^Claude Code Minimum/);
    const easy = plottedPoint(/^Claude Code Easy/);
    const otherEasy = plottedPoint(/^Codex Easy/);
    expect(minimum).toHaveAttribute('tabindex', '0');
    expect(easy).toHaveAttribute('tabindex', '-1');
    act(() => { minimum.focus(); });
    fireEvent.keyDown(minimum, { key: 'ArrowRight' });
    expect(easy).toHaveFocus();
    expect(easy).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(easy, { key: 'Enter' });
    expect(inspection()).toHaveTextContent('Follows Easy');
    expect(screen.getByRole('status')).toHaveTextContent('Inspecting Claude Code Easy');
    fireEvent.click(within(inspection()).getByRole('button', { name: 'Go to preset: Claude Code Minimum' }));
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith(claude, 'minimum');
    fireEvent.keyDown(easy, { key: 'ArrowDown' });
    expect(otherEasy).toHaveFocus();
    fireEvent.keyDown(otherEasy, { key: ' ' });
    expect(inspection()).toHaveTextContent('Codex Easy');
    fireEvent.keyDown(otherEasy, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: /^Preset inspection/ })).toBeNull();
    const maximum = plottedPoint(/^Claude Code Maximum/);
    fireEvent.click(maximum);
    expect(maximum).toHaveAccessibleName(/shared by Hard, Maximum/);
    expect(inspection()).toHaveTextContent('Follows Hard');
    expect(inspection()).toHaveTextContent('72% ± 2 pp');
    expect(within(inspection()).getAllByRole('link', { name: 'Benchmark source' })[0]).toHaveAttribute('target', '_blank');
  });

  it('exposes all tiers in a sortable semantic table and keeps null observations last in both directions', () => {
    const inputs: Providers = [[claude, provider({ easy: preset(sonnet), medium: preset(opus), hard: preset('claude-haiku-5.5') })]];
    render(<Chart providers={inputs}
      catalog={catalog(run(claude, sonnet, 0, 30), run(claude, opus, 4, 60), run(claude, 'claude-haiku-5.5', null, 50))} />);
    const table = showData();
    expect(table).toHaveAccessibleName(/Test benchmark 1.0.*Shared test harness/);
    expect(within(table).getAllByRole('row')).toHaveLength(6);
    const costHeader = within(table).getByRole('columnheader', { name: 'Approx. Cost/Task' });
    const sort = within(costHeader).getByRole('button');
    const order = () => within(table).getAllByRole('row').slice(1).map((item) => item.dataset.testid?.split('-').pop());
    expect(costHeader).toHaveAttribute('aria-sort', 'none');
    fireEvent.click(sort);
    expect(costHeader).toHaveAttribute('aria-sort', 'ascending');
    expect(order()).toEqual(['easy', 'medium', 'minimum', 'hard', 'maximum']);
    fireEvent.click(sort);
    expect(costHeader).toHaveAttribute('aria-sort', 'descending');
    expect(order()).toEqual(['medium', 'easy', 'minimum', 'hard', 'maximum']);
    expect(row(claude, 'hard')).toHaveTextContent('Approximate cost is unavailable');
    expect(within(row(claude, 'hard')).getAllByRole('cell')[3]).toHaveTextContent(/^Unavailable$/);
    const inspect = within(row(claude, 'maximum')).getByRole('button', { name: /Inspect/ });
    fireEvent.click(inspect);
    expect(inspection()).toHaveTextContent('No effective model is available for this tier');
    expect(inspection()).toHaveFocus();
    fireEvent.keyDown(inspection(), { key: 'Escape' });
    expect(inspect).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Hide data' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Hide data' }));
    expect(screen.getByRole('button', { name: 'Show data' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it.each(['Escape', 'Dismiss'])('returns focus to Show data on %s after the table closes', (action) => {
    render(<Chart providers={[[claude, provider({ medium: preset(opus) })]]} catalog={catalog(run(claude, opus, 2, 60))} />);
    showData();
    const trigger = within(row(claude, 'medium')).getByRole('button', { name: 'Inspect Claude Code Medium' });
    fireEvent.click(trigger);
    expect(inspection()).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Hide data' }));
    expect(trigger).not.toBeInTheDocument();
    if (action === 'Escape') fireEvent.keyDown(inspection(), { key: 'Escape' });
    else fireEvent.click(within(inspection()).getByRole('button', { name: 'Dismiss inspection' }));
    expect(screen.queryByRole('region', { name: /^Preset inspection/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show data' })).toHaveFocus();
  });

  it.each(['missing model', 'missing effort', 'fallback list'] as const)('checks the built-in on reset preview with a %s', (scenario) => {
    const custom = { model: opus, effort: 'high' };
    const models = [{ id: opus, label: 'Opus', efforts: ['high'] }];
    if (scenario === 'missing effort') models.push({ id: sonnet, label: 'Sonnet', efforts: ['low'] });
    const inputs: Providers = [[claude, provider({ medium: preset(opus, 'high', {
      source: 'custom', custom, builtin: { model: sonnet, effort: 'high' },
    }) }, { choices: { source: scenario === 'fallback list' ? 'fallback' : 'live', asOf: null, models } })]];
    const testCatalog = catalog(run(claude, opus, 2, 60), run(claude, sonnet, 1, 40));
    const { rerender } = render(<Chart providers={inputs} catalog={testCatalog} />);
    showData();
    expect(row(claude, 'medium')).toHaveTextContent(`Effective: ${opus} · high`);
    rerender(<Chart providers={inputs} catalog={testCatalog} preview={{ [claude]: { medium: null } }} />);
    const previewed = row(claude, 'medium');
    expect(previewed).toHaveTextContent(`Saved: ${opus} · high`);
    expect(previewed).toHaveTextContent('Pending preview');
    if (scenario === 'fallback list') {
      expect(previewed).toHaveTextContent(`Effective: ${sonnet} · high`);
      expect(previewed).toHaveTextContent('40%');
    } else {
      expect(previewed).toHaveTextContent('Effective: Unavailable');
      expect(previewed).toHaveTextContent('No effective model is available for this tier');
    }
  });

  const noEffortMetadata: string[] = [];
  it.each([
    { scenario: 'a live list without effort metadata', builtinModel: sonnet, choiceId: sonnet, customEfforts: noEffortMetadata, builtinEfforts: noEffortMetadata, available: true },
    { scenario: 'an unlisted Claude alias whose family choice advertises only low', builtinModel: 'sonnet', choiceId: 'claude-sonnet-5-5', customEfforts: ['high'], builtinEfforts: ['low'], available: true },
    { scenario: 'an unlisted Claude alias with no family choice', builtinModel: 'sonnet', choiceId: '', customEfforts: ['high'], builtinEfforts: noEffortMetadata, available: true },
    { scenario: 'a listed Claude alias whose choice rejects medium', builtinModel: 'sonnet', choiceId: 'sonnet', customEfforts: ['high'], builtinEfforts: ['low'], available: false },
  ])('previews the built-in with $scenario', ({ builtinModel, choiceId, customEfforts, builtinEfforts, available }) => {
    const models = [{ id: opus, label: 'Opus', efforts: customEfforts }];
    if (choiceId) models.push({ id: choiceId, label: 'Sonnet', efforts: builtinEfforts });
    const inputs: Providers = [[claude, provider({ medium: preset(opus, 'high', {
      source: 'custom', custom: { model: opus, effort: 'high' }, builtin: { model: builtinModel, effort: 'medium' },
    }) }, { choices: { source: 'live', asOf: null, models } })]];
    render(<Chart providers={inputs} catalog={catalog(run(claude, opus, 2, 60), run(claude, sonnet, 1, 40, { effort: 'medium' }))}
      preview={{ [claude]: { medium: null } }} />);
    showData();
    const previewed = row(claude, 'medium');
    expect(previewed).toHaveTextContent('Pending preview');
    expect(previewed).toHaveTextContent(available ? `Effective: ${builtinModel} · medium` : 'Effective: Unavailable');
    if (builtinModel === 'sonnet') expect(previewed).toHaveTextContent('Unbenchmarked');
    else expect(previewed).toHaveTextContent('40%');
  });

  it('preserves saved and effective choices across stale, partially benchmarked and empty catalog views', () => {
    const inputs: Providers = [[claude, provider({
      minimum: preset('opus'),
      easy: preset('claude-sonnet-5-5', 'high', { state: 'stale', custom: { model: 'removed-model', effort: 'high' } }),
      medium: preset(opus, null),
      hard: preset(opus, 'max'),
    })]];
    const testCatalog = catalog(run(claude, sonnet, 1, 40), run(claude, opus, 2, null, { isDefaultEffort: true }));
    render(<Chart providers={inputs} catalog={testCatalog} />);
    showData();
    expect(row(claude, 'minimum')).toHaveTextContent('Unbenchmarked');
    expect(row(claude, 'easy')).toHaveTextContent('Saved: removed-model · high');
    expect(row(claude, 'easy')).toHaveTextContent('Effective: claude-sonnet-5-5 · high');
    expect(row(claude, 'easy')).toHaveTextContent('Stale fallback');
    expect(row(claude, 'easy')).toHaveTextContent('Alias');
    expect(row(claude, 'medium')).toHaveTextContent('Documented effort default · Measured rubric score is unavailable');
    expect(row(claude, 'hard')).toHaveTextContent('The effective effort has no match in this benchmark');
  });
});

describe('Benchmark landscape', () => {
  const LANDSCAPE = catalog(
    run(claude, sonnet, 1, 40), run(claude, opus, 4, 70), run(claude, opus, 9, 65, { effort: 'max' }),
    run(codex, gpt, 2, 55), run(codex, gpt, 5, 60, { effort: 'max' }),
  );
  const models = [{ id: opus, label: 'Opus', efforts: ['high'] }];
  const inputs: Providers = [
    [claude, provider({ medium: preset(opus) }, { choices: { source: 'live', asOf: null, models } })],
    [codex, provider({})],
    ['copilot-cli', provider({})],
  ];
  const landscapePoint = (name: RegExp) => plottedPoint(name);
  const detail = () => screen.getByTestId('helper-pareto-landscape-detail');

  it('shows only selected choices in the overview, and every result of one CLI in its tab, without reading anything', () => {
    const read = vi.spyOn(window.clubhouse.app, 'getHelperRouting');
    const fetched = vi.spyOn(globalThis, 'fetch');
    render(<Chart providers={inputs} catalog={LANDSCAPE} />);
    expect(tab('All providers')).toHaveAttribute('aria-selected', 'true');
    expect(plottedPoint(/^Claude Code Medium,/)).toBeInTheDocument();
    expect(screen.queryAllByTestId('helper-pareto-landscape-point')).toHaveLength(0);
    expect(screen.queryAllByTestId('helper-pareto-frontier')).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Difficulty to assign' })).toBeNull();

    tune('Claude Code');
    expect(screen.getAllByTestId('helper-pareto-landscape-point').map((point) => [point.dataset.provider, point.dataset.standing])).toEqual([
      [claude, 'frontier'], [claude, 'frontier'], [claude, 'backward-bending'],
    ]);
    expect(screen.getAllByTestId('helper-pareto-frontier').map((line) => line.dataset.provider)).toEqual([claude]);
    expect(screen.getAllByTestId('helper-pareto-tier-label').map((label) => label.textContent)).toEqual(['Medium']);
    expect(landscapePoint(/^Benchmark result: claude-opus-5.5, high effort/)).toHaveAccessibleName(/On the Pareto frontier\. Selected for Medium\./);
    expect(screen.queryByTestId('helper-pareto-current-path')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Provider visibility' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back to all providers' }));
    expect(tab('All providers')).toHaveFocus();
    expect(screen.queryAllByTestId('helper-pareto-landscape-point')).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });

  it('keeps an enabled CLI with no results in view and says so, even while Auto excludes it', () => {
    render(<Chart catalog={LANDSCAPE} copilotAuto={false}
      providers={[inputs[0], ['copilot-cli', provider({ medium: preset(sonnet) }, { enabled: true, available: true })]]} />);
    const card = screen.getByRole('button', { name: /^Copilot.*Coverage/ });
    expect(card).toHaveAttribute('aria-pressed', 'true');
    expect(card).toHaveTextContent('Copilot · Excluded from Auto');
    expect(card).toHaveTextContent('Coverage: 0/5 tiers · Unbenchmarked in Test benchmark 1.0');
    tune('Copilot');
    expect(screen.getByTestId('helper-pareto-tuning')).toHaveTextContent('Unbenchmarked in Test benchmark 1.0');
    expect(screen.getByRole('region', { name: 'Helper preset Pareto plot' })).toHaveTextContent('No visible tiers');
  });

  it('shows details of any result by hover, focus and keyboard', () => {
    render(<Chart providers={inputs} catalog={LANDSCAPE} />);
    fireEvent.mouseEnter(plottedPoint(/^Claude Code Medium,/));
    expect(detail()).toHaveTextContent('Selected for Medium · In the CLI’s model list');
    fireEvent.mouseLeave(plottedPoint(/^Claude Code Medium,/));
    expect(detail()).toHaveTextContent('Marks are the models your difficulties use');

    tune('Claude Code');
    const max = landscapePoint(/^Benchmark result: claude-opus-5.5, max effort/);
    fireEvent.mouseEnter(max);
    expect(detail()).toHaveTextContent('claude-opus-5.5 · max · Claude Code');
    expect(detail()).toHaveTextContent('Rubric score: 65% · Approx. cost/task: $9.00 · Costs more than claude-opus-5.5 · high for a lower rubric score');
    expect(detail()).toHaveTextContent('Not selected for a tier · Not in the CLI’s model list');
    fireEvent.mouseLeave(max);
    expect(detail()).toHaveTextContent('Marks labeled with a difficulty are your choices');

    const first = landscapePoint(/^Benchmark result: claude-sonnet-5.5/);
    expect(first).toHaveAttribute('tabindex', '0');
    act(() => { first.focus(); });
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const second = landscapePoint(/^Benchmark result: claude-opus-5.5, high effort/);
    expect(second).toHaveFocus();
    expect(first).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(second, { key: 'Enter' });
    expect(second).toHaveAttribute('aria-pressed', 'true');
    act(() => { second.blur(); });
    expect(detail()).toHaveTextContent('claude-opus-5.5 · high · Claude Code');
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(second).toHaveAttribute('aria-pressed', 'false');
    expect(detail()).toHaveTextContent('Marks labeled with a difficulty are your choices');
  });

  it('lists every point in a filterable table', () => {
    render(<Chart providers={inputs} catalog={LANDSCAPE} />);
    const toggle = screen.getByRole('button', { name: 'Show all benchmarked models' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    const table = screen.getByRole('table', { name: /^All benchmarked models/ });
    expect(within(table).getByRole('columnheader', { name: 'Rubric score' })).toBeInTheDocument();
    expect(screen.getAllByTestId('helper-pareto-landscape-row')).toHaveLength(5);
    expect(screen.getByText('No results in this benchmark: Copilot.')).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: 'Show results for' }), { target: { value: codex } });
    const rows = screen.getAllByTestId('helper-pareto-landscape-row');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toHaveTextContent('gpt-6.2-solmax60%$5.00On the Pareto frontierNot used');
    fireEvent.change(screen.getByRole('combobox', { name: 'Show results for' }), { target: { value: 'copilot-cli' } });
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hide all benchmarked models' }));
    expect(screen.queryByText('No results in this benchmark: Copilot.')).toBeNull();
  });

  it('names the score after the selected dataset', () => {
    render(<Chart providers={inputs} />);
    tune('Claude Code');
    fireEvent.click(screen.getByRole('button', { name: 'Show all benchmarked models' }));
    for (const { id, metricLabel } of CATALOG.benchmarks) {
      fireEvent.change(screen.getByRole('combobox', { name: 'Benchmark' }), { target: { value: id } });
      expect(screen.getByRole('columnheader', { name: metricLabel })).toBeInTheDocument();
      expect(screen.getAllByTestId('helper-pareto-landscape-point')[0]).toHaveAccessibleName(new RegExp(metricLabel.toLowerCase()));
    }
  });

  it('draws the current path beside a preview and marks what each would use', () => {
    render(<Chart providers={inputs} catalog={LANDSCAPE} preview={{ [claude]: { medium: { model: sonnet, effort: 'high' } } }} />);
    expect(screen.getByTestId('helper-pareto-current-path')).toHaveAttribute('data-provider', claude);
    expect(screen.getByText(/The solid path is the preview/)).toBeVisible();
    tune('Claude Code');
    expect(landscapePoint(/^Benchmark result: claude-opus-5.5, high effort/)).toHaveAccessibleName(/Selected for Medium/);
    expect(landscapePoint(/^Benchmark result: claude-sonnet-5.5/)).toHaveAccessibleName(/Previewed for Medium/);
  });
});

describe('Legible plot and inspection', () => {
  const inputs: Providers = [
    [claude, provider({ easy: preset(sonnet), medium: preset(opus), hard: preset(opus) })],
    [codex, provider({ medium: preset(gpt) })],
  ];
  const CATALOG_NEAR = catalog(run(claude, sonnet, 0.23771, 40), run(claude, opus, 4, 70), run(codex, gpt, 4.05, 70.2));
  const labels = () => screen.getAllByTestId('helper-pareto-model-label');
  const box = (text: Element) => {
    const width = Math.max(...[...text.querySelectorAll('tspan')].map((line) => line.textContent!.length)) * 6;
    return { x: Number(text.getAttribute('x')) - width / 2, y: Number(text.getAttribute('y')), width };
  };

  it('labels every selected model without hover, together where marks overlap and otherwise clear of each other', () => {
    render(<Chart providers={inputs} catalog={CATALOG_NEAR} />);
    expect(labels().map((label) => label.textContent).sort()).toEqual(['gpt-6.2-sol high', 'opus-5.5 high', 'sonnet-5.5 high']);
    // Opus and GPT are about a pixel apart, so they share one two-line label.
    const texts = screen.getAllByTestId('helper-pareto-label');
    expect(texts).toHaveLength(2);
    const boxes = texts.map(box);
    for (const [index, a] of boxes.entries()) {
      for (const b of boxes.slice(index + 1)) {
        expect(a.x + a.width <= b.x || b.x + b.width <= a.x || Math.abs(a.y - b.y) >= 13).toBe(true);
      }
    }
  });

  it('labels the difficulties and the rest of the frontier while tuning one CLI', () => {
    render(<Chart providers={inputs} catalog={catalog(run(claude, sonnet, 1, 40), run(claude, opus, 4, 70), run(claude, 'claude-haiku-5.5', 0.5, 20))} />);
    tune('Claude Code');
    expect(screen.getAllByTestId('helper-pareto-tier-label').map((label) => label.textContent)).toEqual(['Easy', 'Medium, Hard']);
    expect(labels().map((label) => label.textContent)).toEqual(['sonnet-5.5 high', 'opus-5.5 high', 'haiku-5.5 high']);
  });

  it('rounds the log axis prices and keeps the exact cost in the details', () => {
    render(<Chart providers={inputs} catalog={CATALOG_NEAR} />);
    const plot = screen.getByRole('region', { name: 'Helper preset Pareto plot' });
    expect(within(plot).getByText('$0.24')).toBeInTheDocument();
    expect(plot).not.toHaveTextContent('$0.23771');
    fireEvent.click(plottedPoint(/^Claude Code Easy/));
    expect(inspection()).toHaveTextContent('$0.23771');
  });

  it('scrolls the inspection into view on selecting a point, with its benchmark, and leaves focus on the point', () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<Chart providers={inputs} catalog={CATALOG_NEAR} />);
    const point = plottedPoint(/^Claude Code Medium/);
    fireEvent.click(point);
    expect(scrolled).toHaveBeenCalledWith({ behavior: 'smooth', block: 'nearest' });
    expect(scrolled.mock.contexts[0]).toBe(inspection());
    expect(point).toHaveFocus();
    expect(inspection()).toHaveTextContent('Test benchmark 1.0');
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });
});

describe('Labels in a crowded narrow plot', () => {
  type Box = { left: number; right: number; top: number; bottom: number };
  const LEVELS = ['minimum', 'easy', 'medium', 'hard', 'maximum'] as const;
  const NAMES = { minimum: 'Minimum', easy: 'Easy', medium: 'Medium', hard: 'Hard', maximum: 'Maximum' };
  /** Model, effort, cost and score, by difficulty: a cluster that was once labelled beside the wrong marks. */
  const CHOICES = [
    [claude, 'Claude Code', [['claude-haiku-5.5', 'low', 0.07, 10.7], ['claude-sonnet-5.5', 'medium', 0.5, 15], ['claude-opus-5.5', 'medium', 1.6, 31.4],
      ['claude-opus-5.6', 'max', 12.68, 56], ['claude-opus-5.6', 'xhigh', 3.12, 57.6]]],
    [codex, 'Codex', [['gpt-6-luna', 'low', 0.02, 4], ['gpt-6.1-sol', 'low', 0.35, 26], ['gpt-6.2-sol', 'high', 0.88, 39.7],
      ['gpt-6.3-astra', 'xhigh', 2.8, 44], ['gpt-6.2-astra', 'low', 1.35, 38.3]]],
  ] as const;

  afterEach(() => { vi.unstubAllGlobals(); });

  const distance = (x: number, y: number, box: Box) => Math.hypot(Math.max(box.left - x, 0, x - box.right), Math.max(box.top - y, 0, y - box.bottom));
  const numbers = (element: Element, names: string[]) => names.map((name) => Number(element.getAttribute(name)));

  it('keeps every label nearer its own mark, with leaders clear of the axis and other labels', () => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private report: (entries: unknown[]) => void) {}
      observe() { this.report([{ contentRect: { width: 320 } }]); }
      disconnect() {}
    });
    const providers: Providers = CHOICES.map(([id, , choices]) => [id, provider(Object.fromEntries(
      choices.map(([model, effort], index) => [LEVELS[index], preset(model, effort)])))]);
    const entries = CHOICES.flatMap(([id, , choices]) => choices.map(([model, effort, cost, score]) => run(id, model, cost, score, { effort })));
    render(<Chart providers={providers} catalog={catalog(...entries)} />);
    const plot = screen.getByRole('region', { name: 'Helper preset Pareto plot' });
    expect(plot.querySelector('svg')).toHaveAttribute('viewBox', '0 0 320 460');

    const marks = new Map(CHOICES.flatMap(([id, name]) => LEVELS.map((level): [string, number[]] => {
      const point = plottedPoint(new RegExp(`^${name} ${NAMES[level]},`));
      return [`${id}/${level}`, point.getAttribute('transform')!.match(/[\d.]+/g)!.map(Number)];
    })));
    const labels = new Map(screen.getAllByTestId('helper-pareto-label').map((text): [string, Box] => {
      const [x, y] = numbers(text, ['x', 'y']);
      const width = text.textContent!.length * 6 + 4;
      return [text.getAttribute('data-label-for')!, { left: x - width / 2, right: x + width / 2, top: y - 10, bottom: y + 3 }];
    }));
    // A label with no honest place is left out, but this cluster has room for nearly all.
    expect(labels.size).toBeGreaterThanOrEqual(9);
    for (const [key, box] of labels) {
      const own = distance(marks.get(key)![0], marks.get(key)![1], box);
      for (const [other, [x, y]] of marks) {
        if (other !== key) expect(own, `${key} label against ${other}`).toBeLessThan(distance(x, y, box));
      }
    }
    // The y axis is at 62.
    for (const leader of screen.queryAllByTestId('helper-pareto-leader')) {
      const [x1, y1, x2, y2] = numbers(leader, ['x1', 'y1', 'x2', 'y2']);
      expect(Math.min(x1, x2)).toBeGreaterThanOrEqual(62);
      expect(Math.max(x1, x2)).toBeGreaterThan(64);
      for (const [key, box] of labels) {
        if (key === leader.getAttribute('data-label-for')) continue;
        for (let step = 0; step <= 100; step++) {
          const x = x1 + (x2 - x1) * step / 100;
          const y = y1 + (y2 - y1) * step / 100;
          expect(x > box.left && x < box.right && y > box.top && y < box.bottom, `${leader.getAttribute('data-label-for')} leader over ${key}`).toBe(false);
        }
      }
    }
  });
});

describe('The label of a mark at the right edge', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([56, 57.6, 60])('sits above or below the mark, off the line that reaches it from a score of %s', (from) => {
    // As wide as the plot is in a 1024px window.
    vi.stubGlobal('ResizeObserver', class {
      constructor(private report: (entries: unknown[]) => void) {}
      observe() { this.report([{ contentRect: { width: 774 } }]); }
      disconnect() {}
    });
    const model = 'claude-opus-5.6';
    render(<Chart providers={[[claude, provider({ easy: preset(sonnet), hard: preset(model, 'xhigh'), maximum: preset(model, 'max') })]]}
      catalog={catalog(run(claude, sonnet, 0.02, 15), run(claude, model, 3.12, from, { effort: 'xhigh' }), run(claude, model, 12.68, 56, { effort: 'max' }))} />);
    const [x, y] = plottedPoint(/^Claude Code Maximum,/).getAttribute('transform')!.match(/[\d.]+/g)!.map(Number);
    expect(x).toBeCloseTo(774 - 35);

    const label = screen.getAllByTestId('helper-pareto-label').find((text) => text.textContent === 'opus-5.6 max')!;
    const width = 'opus-5.6 max'.length * 6 + 4;
    const left = Number(label.getAttribute('x')) - width / 2;
    const top = Number(label.getAttribute('y')) - 10;
    expect(left + width).toBeLessThanOrEqual(774 - 2);
    // Over or under the mark itself, and as near as a centred label, so it needs no leader.
    expect(left).toBeLessThan(x);
    expect(left + width).toBeGreaterThan(x);
    expect(Math.max(top - y, y - top - 13)).toBeCloseTo(12);
    expect(screen.queryAllByTestId('helper-pareto-leader').map((leader) => leader.getAttribute('data-label-for'))).not.toContain(`${claude}/maximum`);

    const line = screen.getAllByTestId('helper-pareto-segment').find((segment) => segment.getAttribute('data-to') === 'maximum')!;
    const [x1, y1, x2, y2] = ['x1', 'y1', 'x2', 'y2'].map((name) => Number(line.getAttribute(name)));
    for (let step = 0; step <= 1000; step++) {
      const at = { x: x1 + (x2 - x1) * step / 1000, y: y1 + (y2 - y1) * step / 1000 };
      expect(at.x > left && at.x < left + width && at.y > top && at.y < top + 13).toBe(false);
    }
  });
});

describe('The label of a mark on the y axis', () => {
  it('stays beside the mark rather than sliding over its rising line', () => {
    render(<Chart providers={[[codex, provider({ minimum: preset('gpt-6-luna', 'low'), easy: preset(gpt, 'low') })]]}
      catalog={catalog(run(codex, 'gpt-6-luna', 0.02, 4, { effort: 'low' }), run(codex, gpt, 0.35, 26, { effort: 'low' }))} />);
    const [x, y] = plottedPoint(/^Codex Minimum,/).getAttribute('transform')!.match(/[\d.]+/g)!.map(Number);
    const label = screen.getAllByTestId('helper-pareto-label').find((text) => text.textContent === 'gpt-6-luna low')!;
    expect(Number(label.getAttribute('x')) - ('gpt-6-luna low'.length * 6 + 4) / 2).toBeCloseTo(x + 12);
    expect(Number(label.getAttribute('y')) - 10 + 6.5).toBeCloseTo(y);
  });
});

describe('Difficulty labels while tuning in a narrow plot', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('names every difficulty, even among the bundled results that crowd its mark', () => {
    vi.stubGlobal('ResizeObserver', class {
      constructor(private report: (entries: unknown[]) => void) {}
      observe() { this.report([{ contentRect: { width: 320 } }]); }
      disconnect() {}
    });
    render(<Chart providers={[[claude, provider({
      minimum: preset('claude-haiku-5.5', 'low'), easy: preset('claude-sonnet-5.5', 'medium'), medium: preset('claude-opus-5.5', 'medium'),
      hard: preset('claude-opus-5.6', 'max'), maximum: preset('claude-opus-5.6', 'xhigh'),
    })]]} />);
    tune('Claude Code');
    expect(screen.getAllByTestId('helper-pareto-tier-label').map((label) => label.textContent).sort())
      .toEqual(['Easy', 'Hard', 'Maximum', 'Medium', 'Minimum']);

    // Each still sits nearer its own mark than any other result.
    const at = (element: Element) => element.getAttribute('transform')!.match(/[\d.]+/g)!.map(Number);
    const results = screen.getAllByTestId('helper-pareto-landscape-point').map(at);
    const chosen = { minimum: 'haiku-5.5, low', easy: 'sonnet-5.5, medium', medium: 'opus-5.5, medium', hard: 'opus-5.6, max', maximum: 'opus-5.6, xhigh' };
    for (const [level, result] of Object.entries(chosen)) {
      const text = screen.getAllByTestId('helper-pareto-label').find((label) => label.getAttribute('data-label-for') === `${claude}/${level}`)!;
      const width = Math.max(...[...text.querySelectorAll('tspan')].map((line) => line.textContent!.length)) * 6;
      const height = text.querySelectorAll('tspan').length * 12 + 1;
      const [cx, top] = [Number(text.getAttribute('x')), Number(text.getAttribute('y')) - 10];
      const distance = ([x, y]: number[]) => Math.hypot(Math.max(cx - width / 2 - x, 0, x - cx - width / 2), Math.max(top - y, 0, y - top - height));
      const own = at(plottedPoint(new RegExp(`^Benchmark result: claude-${result} effort`)));
      for (const other of results) {
        if (other[0] !== own[0] || other[1] !== own[1]) expect(distance(own), level).toBeLessThan(distance(other));
      }
    }
  });
});

describe('Suboptimal choices (#6238)', () => {
  const alert = () => screen.queryByTestId('helper-pareto-alert');
  const listed = (...ids: string[]) => ({ choices: { source: 'live' as const, asOf: null, models: ids.map((id) => ({ id, label: id, efforts: ['high'] })) } });

  it('flags a choice beaten by one the CLI offers, and opens that CLI at the difficulty', () => {
    const onPreviewOptimize = vi.fn();
    render(<Chart onPreviewOptimize={onPreviewOptimize} onAssignPreset={vi.fn(async () => true)}
      providers={[
        [claude, provider({ hard: preset(opus), maximum: preset(opus, 'high', { follows: 'hard' }) }, listed(opus, sonnet))],
        [codex, provider({ hard: preset(gpt) }, listed(gpt))],
      ]}
      catalog={catalog(run(claude, opus, 4, 50), run(claude, sonnet, 1, 60), run(codex, gpt, 9, 40))} />);
    expect(alert()).toHaveTextContent('2 difficulties have a better option on this benchmark');
    expect(alert()).toHaveTextContent('Claude Code · Hard, Maximum');
    // Beaten only by another CLI, so there is nothing to change on this one.
    expect(alert()).not.toHaveTextContent('Codex');
    fireEvent.click(within(alert()!).getByRole('button', { name: 'Preview Auto-optimize' }));
    expect(onPreviewOptimize).toHaveBeenCalledTimes(1);
    fireEvent.click(within(alert()!).getByRole('button', { name: 'Tune Claude Code' }));
    expect(tab('Claude Code')).toHaveAttribute('aria-selected', 'true');
    expect(tab('Claude Code')).toHaveFocus();
    expect(within(screen.getByRole('group', { name: 'Difficulty to assign' })).getByRole('button', { name: /^Hard/ })).toHaveAttribute('aria-pressed', 'true');
    expect(alert()).toHaveTextContent('Hard, Maximum: claude-opus-5.5 · high scores 50% for $4.00. claude-sonnet-5.5 · high scores 60% for $1.00.');
  });

  it.each([
    ['costs more for the same score', run(claude, opus, 4, 60), 'Medium: claude-opus-5.5 · high scores 60% for $4.00.'],
    ['is cheaper but scores below an easier one', run(claude, opus, 1, 40), 'Medium: claude-opus-5.5 · high scores 40% for $1.00. Easy already scores higher'],
  ])('flags a difficulty that %s', (_name, medium, text) => {
    render(<Chart providers={[[claude, provider({ easy: preset(sonnet), medium: preset(opus) })]]} catalog={catalog(run(claude, sonnet, 2, 60), medium)} />);
    expect(alert()).toHaveTextContent('1 difficulty has a better option');
    tune('Claude Code');
    expect(alert()).toHaveTextContent(text);
  });

  it('stays quiet when each step up costs more and scores higher', () => {
    render(<Chart providers={[[claude, provider({ easy: preset(sonnet), medium: preset(opus) }, listed(opus, sonnet))]]}
      catalog={catalog(run(claude, sonnet, 1, 40), run(claude, opus, 4, 70))} />);
    expect(alert()).toBeNull();
  });

  it('claims nothing about an unselected model from a fallback list, which can still be assigned', () => {
    const models = [opus, sonnet].map((id) => ({ id, label: id, efforts: ['high'] }));
    const beaten = catalog(run(claude, opus, 4, 50), run(claude, sonnet, 1, 60));
    const shown = (source: 'live' | 'fallback'): Providers => [[claude, provider({ medium: preset(opus) }, { choices: { source, asOf: null, models } })]];
    const onAssignPreset = vi.fn(async () => true);
    const { rerender } = render(<Chart providers={shown('live')} catalog={beaten} onAssignPreset={onAssignPreset} />);
    expect(alert()).toBeInTheDocument();
    rerender(<Chart providers={shown('fallback')} catalog={beaten} onAssignPreset={onAssignPreset} />);
    expect(alert()).toBeNull();
    tune('Claude Code');
    expect(alert()).toBeNull();
    expect(plottedPoint(/^Benchmark result: claude-sonnet-5.5/)).toHaveAccessibleName(/Select to use for Medium\./);
  });

  it('compares each difficulty with the best earlier one measured the same way', () => {
    const other = { harness: 'Another harness' };
    render(<Chart providers={[[claude, provider({ easy: preset(sonnet), medium: preset('claude-haiku-5.5'), hard: preset(opus) })]]}
      catalog={catalog(run(claude, sonnet, 5, 60, other), run(claude, 'claude-haiku-5.5', 9, 90), run(claude, opus, 1, 40, other))} />);
    tune('Claude Code');
    expect(alert()).toHaveTextContent('1 difficulty has a better option');
    expect(alert()).toHaveTextContent('Hard: claude-opus-5.5 · high scores 40% for $1.00. Easy already scores higher: claude-sonnet-5.5 · high scores 60% for $5.00.');
  });

  it.each([
    ['the CLI does not offer', {}],
    ['was measured another way', { harness: 'Another harness' }],
  ])('stays quiet about a better result that %s', (_name, extra) => {
    render(<Chart providers={[[claude, provider({ medium: preset(opus) }, listed(opus, ...('harness' in extra ? [sonnet] : [])))]]}
      catalog={catalog(run(claude, opus, 4, 50), run(claude, sonnet, 1, 60, extra))} />);
    expect(alert()).toBeNull();
  });
});

describe('Assigning from the chart (#6238)', () => {
  const inputs: Providers = [[claude, provider({ easy: preset(sonnet), medium: preset(sonnet), hard: preset(opus) }, {
    choices: { source: 'live', asOf: null, models: [{ id: sonnet, label: 'Sonnet', efforts: ['high'] }, { id: opus, label: 'Opus', efforts: ['high', 'max'] }] },
  })]];
  const CANDIDATES = catalog(run(claude, sonnet, 1, 40), run(claude, opus, 4, 70), run(claude, opus, 9, 75, { effort: 'max' }), run(claude, 'claude-haiku-5.5', 0.5, 20));
  const target = (name: RegExp) => within(screen.getByRole('group', { name: 'Difficulty to assign' })).getByRole('button', { name });
  const open = (props: Partial<Parameters<typeof HelperParetoChart>[0]> = {}) => {
    const onAssignPreset = vi.fn(async () => true);
    render(<Chart providers={inputs} catalog={CANDIDATES} onAssignPreset={onAssignPreset} {...props} />);
    tune('Claude Code');
    return onAssignPreset;
  };

  it('assigns a clicked result to the chosen difficulty and says it was saved', async () => {
    const onAssignPreset = open();
    expect(target(/^Medium/)).toHaveAttribute('aria-pressed', 'true');
    expect(target(/^Medium/)).toHaveTextContent('claude-sonnet-5.5 · high');
    fireEvent.click(target(/^Hard/));
    const max = plottedPoint(/^Benchmark result: claude-opus-5.5, max effort/);
    expect(max).toHaveAccessibleName(/Select to use for Hard\./);
    fireEvent.click(max);
    expect(onAssignPreset).toHaveBeenCalledTimes(1);
    expect(onAssignPreset).toHaveBeenCalledWith(claude, 'hard', { model: opus, effort: 'max' });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Claude Code Hard now uses claude-opus-5.5 · max.'));
    expect(target(/^Hard/)).toHaveAttribute('aria-pressed', 'true');
  });

  it.each(['Enter', ' '])('assigns with the keyboard (%j), including a result another difficulty uses', async (key) => {
    const onAssignPreset = open();
    const used = plottedPoint(/^Benchmark result: claude-opus-5.5, high effort/);
    expect(used).toHaveAccessibleName(/Selected for Hard\. Select to use for Medium\./);
    act(() => { used.focus(); });
    fireEvent.keyDown(used, { key });
    expect(onAssignPreset).toHaveBeenCalledWith(claude, 'medium', { model: opus, effort: 'high' });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Claude Code Medium now uses'));
  });

  it('saves nothing for the current choice, a model the CLI does not offer, or while busy', () => {
    const onAssignPreset = open();
    const current = plottedPoint(/^Benchmark result: claude-sonnet-5.5/);
    expect(current).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(current);
    const missing = plottedPoint(/^Benchmark result: claude-haiku-5.5/);
    expect(missing).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(missing);
    expect(screen.getByTestId('helper-pareto-landscape-detail')).toHaveTextContent('Not in the CLI’s model list, so it can’t be assigned.');
    expect(onAssignPreset).not.toHaveBeenCalled();
    cleanup();
    const whileBusy = open({ assignDisabled: true });
    fireEvent.click(plottedPoint(/^Benchmark result: claude-opus-5.5, max effort/));
    expect(whileBusy).not.toHaveBeenCalled();
  });

  it('assigns a result with no known cost from the table, and marks the one in use', async () => {
    const onAssignPreset = open({ catalog: catalog(run(claude, sonnet, 1, 40), run(claude, opus, null, 70), run(claude, 'claude-haiku-5.5', 0.5, 20)) });
    expect(screen.queryByRole('button', { name: /^Benchmark result: claude-opus-5.5/ })).toBeNull();
    expect(screen.getByText(/1 result has no known score or cost/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Show all benchmarked models' }));
    const table = within(screen.getByRole('table', { name: /^All benchmarked models/ }));
    const inUse = table.getByRole('button', { name: 'Medium uses claude-sonnet-5.5 · high now' });
    expect(inUse).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(inUse);
    expect(onAssignPreset).not.toHaveBeenCalled();
    expect(table.getByText('Can’t be assigned')).toBeVisible();
    fireEvent.click(table.getByRole('button', { name: 'Use claude-opus-5.5 · high for Medium' }));
    expect(onAssignPreset).toHaveBeenCalledTimes(1);
    expect(onAssignPreset).toHaveBeenCalledWith(claude, 'medium', { model: opus, effort: 'high' });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Claude Code Medium now uses claude-opus-5.5 · high.'));
  });

  it('shows no assign buttons in the overview table or where the page cannot save', () => {
    open({ onAssignPreset: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Show all benchmarked models' }));
    expect(screen.queryByRole('columnheader', { name: 'Assign' })).toBeNull();
    cleanup();
    render(<Chart providers={inputs} catalog={CANDIDATES} onAssignPreset={vi.fn(async () => true)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show all benchmarked models' }));
    expect(screen.queryByRole('columnheader', { name: 'Assign' })).toBeNull();
  });

  it('says when a pick was not saved', async () => {
    open({ onAssignPreset: vi.fn(async () => false) });
    fireEvent.click(plottedPoint(/^Benchmark result: claude-opus-5.5, max effort/));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Claude Code Medium wasn’t saved.'));
  });

  it('only shows results where the page cannot save', () => {
    open({ onAssignPreset: undefined, remoteHostName: 'Mac Mini' });
    expect(screen.queryByRole('group', { name: 'Difficulty to assign' })).toBeNull();
    expect(screen.getByText(/This chart only shows results here/)).toBeVisible();
    const max = plottedPoint(/^Benchmark result: claude-opus-5.5, max effort/);
    expect(max).not.toHaveAccessibleName(/Select to use/);
    fireEvent.click(max);
    expect(screen.getByTestId('helper-pareto-landscape-detail')).toHaveTextContent('claude-opus-5.5 · max');
  });
});
