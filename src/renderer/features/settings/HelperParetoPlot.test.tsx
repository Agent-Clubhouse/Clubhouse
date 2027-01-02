import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  benchmarkEntryKey,
  buildBenchmarkLandscape,
  buildParetoView,
  BUNDLED_BENCHMARK_CATALOG,
  type BenchmarkDataset,
  type BenchmarkEntry,
  type LandscapePoint,
  type ParetoCellInput,
  type ParetoPoint,
  type ParetoProviderInput,
  type ParetoView,
  type ProviderLandscape,
} from '../../../shared/helper-benchmarks';
import type { AutoLevel, PresetCellView, ProviderRoutingView } from '../../../shared/helper-routing';
import { Plot, ProviderMarker, providerStyle } from './HelperParetoPlot';

type Eligible = Extract<ProviderRoutingView, { autoEligible: true }>;

const CLAUDE = 'claude-code';
const CODEX = 'codex-cli';
const COPILOT = 'copilot-cli';
const ANTIGRAVITY = 'antigravity-cli';

function makeEntry(
  provider: BenchmarkEntry['provider'],
  canonicalModelId: string,
  costUsdPerTask: number | null,
  successRatePct: number | null,
  extra: Partial<BenchmarkEntry> = {},
): BenchmarkEntry {
  return {
    provider,
    canonicalModelId,
    aliases: [],
    modelFamily: canonicalModelId.replace(/-\d.*$/, ''),
    modelVersion: canonicalModelId.match(/\d.*$/)?.[0] ?? '1',
    effort: 'high',
    isDefaultEffort: false,
    costUsdPerTask,
    successRatePct,
    uncertaintyPct: null,
    notes: '',
    costBasis: costUsdPerTask === null ? 'unavailable' : 'measured-api-equivalent',
    sourceUrl: 'https://example.test/bench',
    harness: 'Shared test harness',
    ...extra,
  };
}

function makeDataset(...entries: BenchmarkEntry[]): BenchmarkDataset {
  return {
    ...BUNDLED_BENCHMARK_CATALOG.benchmarks[0],
    id: 'test-benchmark',
    name: 'Test benchmark',
    version: '1.0',
    metricLabel: 'Rubric score',
    entries,
  };
}

function cell(model: string | null, effort: string | null = 'high', extra: Partial<ParetoCellInput> = {}): ParetoCellInput {
  const value = model === null ? null : { model, effort };
  return {
    effective: value,
    custom: null,
    builtin: value ?? { model: '', effort: null },
    state: 'valid',
    ...extra,
  };
}

function providerInput(provider: string, overrides: Partial<Record<AutoLevel, ParetoCellInput>> = {}): ParetoProviderInput {
  const empty = cell(null, null);
  return {
    provider,
    cells: {
      minimum: empty,
      easy: empty,
      medium: empty,
      hard: empty,
      maximum: empty,
      ...overrides,
    },
  };
}

function routingView(
  cells: Partial<Eligible['cells']> = {},
  extra: Partial<Eligible> = {},
): Eligible {
  const emptyCell: PresetCellView = {
    effective: null,
    builtin: { model: 'missing', effort: null },
    custom: null,
    state: 'valid',
    source: 'builtin',
    editable: true,
  };
  return {
    autoEligible: true,
    autoCandidate: true,
    choices: { models: [], asOf: null, source: 'live' },
    quota: { state: 'unknown', source: 'none', asOf: null },
    cells: { minimum: emptyCell, easy: emptyCell, medium: emptyCell, hard: emptyCell, maximum: emptyCell, ...cells },
    ...extra,
  };
}

function emptyView(): ParetoView {
  return {
    providers: [],
    dominations: [],
    costDomain: { min: 0, max: 1, hasZeroCost: false },
    scoreDomain: { min: 0, max: 100 },
  };
}

function defaultProps(overrides: Partial<ComponentProps<typeof Plot>> = {}): ComponentProps<typeof Plot> {
  const view = overrides.view ?? emptyView();
  return {
    view,
    detailed: false,
    landscape: [],
    landscapePressed: () => false,
    landscapeAction: () => null,
    landscapeUse: () => null,
    costDomain: view.costDomain,
    metricLabel: 'Rubric score',
    logarithmic: true,
    onPointFocus: vi.fn(),
    onInspect: vi.fn(),
    onDismiss: vi.fn(),
    onLandscapeHover: vi.fn(),
    onLandscapeFocus: vi.fn(),
    onLandscapeActivate: vi.fn(),
    onLandscapeDismiss: vi.fn(),
    ...overrides,
  };
}

function parseTranslate(element: Element): [number, number] {
  const match = element.getAttribute('transform')?.match(/translate\(([-.\d]+)\s+([-.\d]+)\)/);
  if (!match) throw new Error(`Missing translate transform on element: ${element.outerHTML}`);
  return [Number(match[1]), Number(match[2])];
}

function estimateLabelBox(textEl: Element): { left: number; right: number; top: number; bottom: number } {
  const tspans = [...textEl.querySelectorAll('tspan')];
  const widths = tspans.map((span) => {
    const isTier = span.getAttribute('data-testid') === 'helper-pareto-tier-label';
    return (span.textContent?.length ?? 0) * (isTier ? 6.6 : 6);
  });
  const width = Math.max(0, ...widths) + 4;
  const height = 13 + 12 * Math.max(0, tspans.length - 1);
  const cx = Number(textEl.getAttribute('x'));
  const top = Number(textEl.getAttribute('y')) - 10;
  return { left: cx - width / 2, right: cx + width / 2, top, bottom: top + height };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('providerStyle and ProviderMarker', () => {
  it('assigns distinct built-in shapes and colors and falls back for unknown providers', () => {
    expect(providerStyle(CLAUDE)).toEqual({ shape: 'circle', color: 'text-ctp-peach' });
    expect(providerStyle(CODEX)).toEqual({ shape: 'square', color: 'text-ctp-green' });
    expect(providerStyle(COPILOT)).toEqual({ shape: 'triangle', color: 'text-ctp-mauve' });
    expect(providerStyle(ANTIGRAVITY)).toEqual({ shape: 'diamond', color: 'text-ctp-blue' });
    expect(providerStyle('custom-provider')).toEqual({ shape: 'circle', color: 'text-ctp-overlay1' });
  });

  it('renders filled and hollow SVG markers for each shape', () => {
    const { container } = render(
      <svg>
        <g data-testid="circle-filled"><ProviderMarker shape="circle" /></g>
        <g data-testid="square-hollow"><ProviderMarker shape="square" hollow /></g>
        <g data-testid="triangle-filled"><ProviderMarker shape="triangle" /></g>
        <g data-testid="diamond-hollow"><ProviderMarker shape="diamond" hollow /></g>
      </svg>,
    );

    const circle = container.querySelector('[data-testid="circle-filled"] circle');
    expect(circle).toHaveAttribute('fill', 'currentColor');
    expect(circle).not.toHaveAttribute('stroke');

    const square = container.querySelector('[data-testid="square-hollow"] rect');
    expect(square).toHaveAttribute('fill', 'none');
    expect(square).toHaveAttribute('stroke', 'currentColor');
    expect(square).toHaveAttribute('stroke-width', '1.6');

    const triangle = container.querySelector('[data-testid="triangle-filled"] path');
    expect(triangle).toHaveAttribute('fill', 'currentColor');

    const diamond = container.querySelector('[data-testid="diamond-hollow"] path');
    expect(diamond).toHaveAttribute('fill', 'none');
    expect(diamond).toHaveAttribute('stroke', 'currentColor');
  });
});

describe('Plot empty, single-point, and degenerate-domain handling', () => {
  it('renders only the empty message and no SVG when neither presets nor landscape have plottable points', () => {
    const unplottableDataset = makeDataset(
      makeEntry(CLAUDE, 'claude-opus-5.5', null, 60),
      makeEntry(CODEX, 'gpt-6.2-sol', 2, null),
    );
    const view = buildParetoView({
      benchmark: unplottableDataset,
      providers: [providerInput(CLAUDE, { medium: cell('claude-opus-5.5') })],
    });
    const landscape = buildBenchmarkLandscape(unplottableDataset, [[CLAUDE, routingView()]]);

    const { container } = render(<Plot {...defaultProps({ view, landscape, metricLabel: 'Resolution rate' })} />);
    const region = screen.getByRole('region', { name: 'Helper preset Pareto plot' });
    expect(region).toHaveTextContent('No visible tiers have both a measured resolution rate and a known cost. Show data to review individual tiers.');
    expect(container.querySelector('svg')).toBeNull();
  });

  it('keeps the plot visible with the no-tiers notice when landscape has plottable entries but presets do not', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-sonnet-5.5', 1, 45),
      makeEntry(CLAUDE, 'claude-opus-5.5', 4, 72),
    );
    const landscape = buildBenchmarkLandscape(dataset, [[CLAUDE, routingView()]]);

    render(<Plot {...defaultProps({
      view: emptyView(),
      landscape,
      detailed: true,
      costDomain: { min: 1, max: 4 },
    })} />);

    const region = screen.getByRole('region', { name: 'Helper preset Pareto plot' });
    expect(region).toHaveTextContent('No visible tiers have both a measured rubric score and a known cost.');
    expect(screen.getAllByTestId('helper-pareto-landscape-point')).toHaveLength(2);
    expect(screen.getByTestId('helper-pareto-frontier')).toHaveAttribute('data-provider', CLAUDE);
  });

  it('handles equal min/max cost domain in logarithmic mode without NaN coordinates', () => {
    const dataset = makeDataset(makeEntry(CLAUDE, 'claude-opus-5.5', 2, 65));
    const view = buildParetoView({
      benchmark: dataset,
      providers: [providerInput(CLAUDE, { medium: cell('claude-opus-5.5') })],
    });
    expect(view.costDomain).toEqual({ min: 2, max: 2, hasZeroCost: false });

    render(<Plot {...defaultProps({ view, logarithmic: true })} />);
    const point = screen.getByRole('button', { name: /^Claude Code Medium,/ });
    const [x, y] = parseTranslate(point);
    // Centered between LEFT (62) and plotRight (600 - 35 = 565) => 313.5
    expect(x).toBeCloseTo((62 + 565) / 2, 1);
    expect(Number.isFinite(y)).toBe(true);
    expect(screen.getByText('Approximate USD / task (log)')).toBeInTheDocument();
  });

  it('handles zero-only degenerate domain in linear mode using the max || 1 fallback', () => {
    const dataset = makeDataset(makeEntry(CLAUDE, 'claude-sonnet-5.5', 0, 50));
    const view = buildParetoView({
      benchmark: dataset,
      providers: [providerInput(CLAUDE, { easy: cell('claude-sonnet-5.5') })],
    });
    expect(view.costDomain).toEqual({ min: 0, max: 0, hasZeroCost: true });

    render(<Plot {...defaultProps({ view, logarithmic: false })} />);
    const point = screen.getByRole('button', { name: /^Claude Code Easy,/ });
    const [x, y] = parseTranslate(point);
    expect(x).toBeCloseTo(62, 1);
    expect(Number.isFinite(y)).toBe(true);
    expect(screen.getByText('Approximate USD / task (linear)')).toBeInTheDocument();
    expect(screen.getByText('$0')).toBeInTheDocument();
    expect(screen.getByText('$1.00')).toBeInTheDocument();
  });

  it('does not render a frontier polyline for a single-point frontier', () => {
    const dataset = makeDataset(makeEntry(CLAUDE, 'claude-opus-5.5', 3, 70));
    const landscape = buildBenchmarkLandscape(dataset, [[CLAUDE, routingView()]]);
    expect(landscape[0].frontier).toHaveLength(1);

    render(<Plot {...defaultProps({
      view: emptyView(),
      landscape,
      detailed: true,
      costDomain: { min: 3, max: 3 },
    })} />);

    expect(screen.getAllByTestId('helper-pareto-landscape-point')).toHaveLength(1);
    expect(screen.queryByTestId('helper-pareto-frontier')).toBeNull();
  });
});

describe('Plot frontier, segments, dominations, preview path, and coincident points', () => {
  it('renders frontier polylines, regression segments, domination rings, coincident count badges, and current preview paths', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-haiku-5.5', 0.5, 40),
      makeEntry(CLAUDE, 'claude-sonnet-5.5', 2, 70),
      makeEntry(CLAUDE, 'claude-opus-5.5', 5, 65),
      makeEntry(CODEX, 'gpt-6.2-sol', 3, 60),
    );
    const providers = [
      providerInput(CLAUDE, {
        minimum: cell('claude-haiku-5.5'),
        easy: cell('claude-sonnet-5.5'),
        medium: cell('claude-sonnet-5.5'),
        hard: cell('claude-opus-5.5'),
      }),
      providerInput(CODEX, {
        easy: cell('gpt-6.2-sol'),
      }),
    ];
    const currentView = buildParetoView({ benchmark: dataset, providers });
    const previewView = buildParetoView({
      benchmark: dataset,
      providers,
      preview: { [CLAUDE]: { hard: { model: 'claude-opus-5.5', effort: 'high' } } },
    });
    const landscape = buildBenchmarkLandscape(dataset, [
      [CLAUDE, routingView({}, { choices: { source: 'live', asOf: null, models: [{ id: 'claude-sonnet-5.5', label: 'Sonnet', efforts: ['high'] }] } })],
      [CODEX, routingView()],
    ]);

    const { container } = render(
      <Plot
        {...defaultProps({
          view: previewView,
          currentView,
          landscape,
          activeTier: 'easy',
          inspected: previewView.providers[0].points.find((p) => p.tier === 'hard'),
        })}
      />,
    );

    // Only Claude has a frontier with > 1 point.
    const frontiers = screen.getAllByTestId('helper-pareto-frontier');
    expect(frontiers).toHaveLength(1);
    expect(frontiers[0]).toHaveAttribute('data-provider', CLAUDE);

    // Only Claude has pending changes, so only Claude renders the dotted current path.
    const currentPaths = screen.getAllByTestId('helper-pareto-current-path');
    expect(currentPaths).toHaveLength(1);
    expect(currentPaths[0]).toHaveAttribute('data-provider', CLAUDE);

    // Regression segment medium -> hard is dashed yellow and marked as preview.
    const segments = screen.getAllByTestId('helper-pareto-segment');
    const regressionSeg = segments.find((s) => s.getAttribute('data-from') === 'medium' && s.getAttribute('data-to') === 'hard');
    expect(regressionSeg).toHaveAttribute('data-regression', 'downward');
    expect(regressionSeg).toHaveAttribute('data-preview', 'true');
    expect(regressionSeg).toHaveAttribute('stroke-dasharray', '5 3');
    expect(regressionSeg).toHaveClass('text-ctp-yellow');

    // Coincident group (easy + medium) renders a single ×2 badge and notes shared tiers in accessible names.
    expect(screen.getByText('×2')).toBeInTheDocument();
    const easyBtn = screen.getByRole('button', { name: /^Claude Code Easy,/ });
    const mediumBtn = screen.getByRole('button', { name: /^Claude Code Medium,/ });
    expect(easyBtn).toHaveAccessibleName(/shared by Easy, Medium/);
    expect(mediumBtn).toHaveAccessibleName(/shared by Easy, Medium/);

    // Inspected point has aria-pressed=true.
    const hardBtn = screen.getByRole('button', { name: /^Claude Code Hard,/ });
    expect(hardBtn).toHaveAttribute('aria-pressed', 'true');
    expect(easyBtn).toHaveAttribute('aria-pressed', 'false');

    // Dominated points (Claude Hard and Codex Easy) get dashed red domination rings.
    const dominatedRings = container.querySelectorAll('circle.text-ctp-red[stroke-dasharray="2 2"]');
    expect(dominatedRings.length).toBeGreaterThanOrEqual(2);
  });

  it('renders landscape point semantics, availability dimming, action text, and disabled state in detailed mode', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-sonnet-5.5', 1, 50),
      makeEntry(CLAUDE, 'claude-opus-5.5', 4, 75),
      makeEntry(CLAUDE, 'claude-opus-5.5', 8, 70, { effort: 'max' }),
    );
    const view = buildParetoView({
      benchmark: dataset,
      providers: [providerInput(CLAUDE, { easy: cell('claude-sonnet-5.5'), medium: cell('claude-opus-5.5') })],
    });
    const landscape = buildBenchmarkLandscape(dataset, [[
      CLAUDE,
      routingView({}, { choices: { source: 'live', asOf: null, models: [{ id: 'claude-opus-5.5', label: 'Opus', efforts: ['high'] }] } }),
    ]]);
    const opusHighKey = benchmarkEntryKey(dataset.entries[1]);

    render(
      <Plot
        {...defaultProps({
          view,
          landscape,
          detailed: true,
          landscapeKey: opusHighKey,
          landscapePressed: (point) => point.key === opusHighKey,
          landscapeUse: (point) => (point.key === opusHighKey ? 'Selected for Medium' : null),
          landscapeAction: (point) => (point.available ? { text: 'Assign to Medium.', disabled: false } : { text: 'Not listed.', disabled: true }),
        })}
      />,
    );

    // Preset points are non-interactive overlays in detailed mode, so only landscape points are buttons.
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    expect(screen.queryByText(/×/)).toBeNull();

    const opusHigh = screen.getByRole('button', { name: /claude-opus-5\.5, high effort/ });
    expect(opusHigh).toHaveAttribute('aria-pressed', 'true');
    expect(opusHigh).not.toHaveAttribute('aria-disabled');
    expect(opusHigh).toHaveAccessibleName(/On the Pareto frontier\. Selected for Medium\. Assign to Medium\./);

    const opusMax = screen.getByRole('button', { name: /claude-opus-5\.5, max effort/ });
    expect(opusMax).toHaveAttribute('data-standing', 'backward-bending');
    expect(opusMax).toHaveAttribute('aria-disabled', 'true');
    expect(opusMax).toHaveAccessibleName(/Costs more than claude-opus-5\.5 · high for a lower rubric score\. Not listed\./);
    // Unavailable point renders its marker group at 0.3 opacity.
    expect(opusMax.querySelector('g[opacity="0.3"]')).not.toBeNull();

    // Detailed mode renders difficulty tier labels and the detailed screen-reader hint.
    expect(screen.getAllByTestId('helper-pareto-tier-label').map((el) => el.textContent).sort()).toEqual(['Easy', 'Medium']);
    expect(screen.getByText(/Each mark is a benchmarked model and effort/)).toBeInTheDocument();
  });
});

describe('Plot keyboard navigation, focus, hover, and selection callbacks', () => {
  it('supports roving tabindex, arrow navigation across providers (skipping empty ones), hover, click, Enter, Space, and Escape for preset points', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-sonnet-5.5', 1, 45),
      makeEntry(CLAUDE, 'claude-opus-5.5', 4, 72),
      makeEntry(CODEX, 'gpt-6.2-sol', 2, 60),
      makeEntry(CODEX, 'gpt-6.3-astra', 5, 80),
    );
    const view = buildParetoView({
      benchmark: dataset,
      providers: [
        providerInput(CLAUDE, { easy: cell('claude-sonnet-5.5'), hard: cell('claude-opus-5.5') }),
        // Empty middle provider series should be skipped on ArrowDown / ArrowUp.
        providerInput(COPILOT, {}),
        providerInput(CODEX, { easy: cell('gpt-6.2-sol'), maximum: cell('gpt-6.3-astra') }),
      ],
    });
    const onPointFocus = vi.fn();
    const onInspect = vi.fn();
    const onDismiss = vi.fn();
    const onLandscapeHover = vi.fn();

    render(<Plot {...defaultProps({ view, onPointFocus, onInspect, onDismiss, onLandscapeHover })} />);

    const claudeEasy = screen.getByRole('button', { name: /^Claude Code Easy,/ });
    const claudeHard = screen.getByRole('button', { name: /^Claude Code Hard,/ });
    const codexEasy = screen.getByRole('button', { name: /^Codex Easy,/ });
    const codexMax = screen.getByRole('button', { name: /^Codex Maximum,/ });

    // Initial roving tab stop is the first plottable point.
    expect(claudeEasy).toHaveAttribute('tabindex', '0');
    expect(claudeHard).toHaveAttribute('tabindex', '-1');
    expect(codexEasy).toHaveAttribute('tabindex', '-1');

    act(() => { claudeEasy.focus(); });
    expect(onPointFocus).toHaveBeenLastCalledWith('easy');

    // ArrowRight moves along Claude series; roving tabindex follows.
    fireEvent.keyDown(claudeEasy, { key: 'ArrowRight' });
    expect(claudeHard).toHaveFocus();
    expect(claudeHard).toHaveAttribute('tabindex', '0');
    expect(claudeEasy).toHaveAttribute('tabindex', '-1');
    expect(onPointFocus).toHaveBeenLastCalledWith('hard');

    // ArrowDown skips empty Copilot series and lands on nearest tier in Codex (maximum is 1 step from hard vs easy 2 steps).
    fireEvent.keyDown(claudeHard, { key: 'ArrowDown' });
    expect(codexMax).toHaveFocus();

    // ArrowLeft moves back to Codex Easy.
    fireEvent.keyDown(codexMax, { key: 'ArrowLeft' });
    expect(codexEasy).toHaveFocus();

    // ArrowUp jumps back across empty Copilot series to nearest tier in Claude (easy).
    fireEvent.keyDown(codexEasy, { key: 'ArrowUp' });
    expect(claudeEasy).toHaveFocus();

    // Enter and Space inspect the focused point; Escape dismisses.
    fireEvent.keyDown(claudeEasy, { key: 'Enter' });
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect((onInspect.mock.calls[0][0] as ParetoPoint).tier).toBe('easy');

    fireEvent.keyDown(claudeEasy, { key: ' ' });
    expect(onInspect).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(claudeEasy, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Unhandled keys do not trigger callbacks.
    fireEvent.keyDown(claudeEasy, { key: 'a' });
    expect(onInspect).toHaveBeenCalledTimes(2);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // Hover and click callbacks.
    fireEvent.mouseEnter(codexEasy);
    expect(onLandscapeHover).toHaveBeenLastCalledWith(benchmarkEntryKey(dataset.entries[2]));
    fireEvent.mouseLeave(codexEasy);
    expect(onLandscapeHover).toHaveBeenLastCalledWith(undefined);

    fireEvent.click(codexMax);
    expect(codexMax).toHaveFocus();
    expect((onInspect.mock.calls[2][0] as ParetoPoint).tier).toBe('maximum');
  });

  it('supports keyboard navigation, focus/blur, hover, click, Enter, Space, and Escape for landscape points', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-sonnet-5.5', 1, 45),
      makeEntry(CLAUDE, 'claude-opus-5.5', 5, 75),
      makeEntry(CODEX, 'gpt-6.2-sol', 1.2, 50),
      makeEntry(CODEX, 'gpt-6.3-astra', 6, 82),
    );
    const landscape: ProviderLandscape[] = buildBenchmarkLandscape(dataset, [
      [CLAUDE, routingView()],
      [CODEX, routingView()],
    ]);
    const onLandscapeHover = vi.fn();
    const onLandscapeFocus = vi.fn();
    const onLandscapeActivate = vi.fn();
    const onLandscapeDismiss = vi.fn();

    render(
      <Plot
        {...defaultProps({
          view: emptyView(),
          landscape,
          detailed: true,
          costDomain: { min: 1, max: 6 },
          onLandscapeHover,
          onLandscapeFocus,
          onLandscapeActivate,
          onLandscapeDismiss,
        })}
      />,
    );

    const sonnet = screen.getByRole('button', { name: /claude-sonnet-5\.5/ });
    const opus = screen.getByRole('button', { name: /claude-opus-5\.5/ });
    const gptSol = screen.getByRole('button', { name: /gpt-6\.2-sol/ });
    const gptAstra = screen.getByRole('button', { name: /gpt-6\.3-astra/ });

    expect(sonnet).toHaveAttribute('tabindex', '0');
    expect(opus).toHaveAttribute('tabindex', '-1');

    act(() => { sonnet.focus(); });
    expect(onLandscapeFocus).toHaveBeenLastCalledWith(benchmarkEntryKey(dataset.entries[0]));

    fireEvent.keyDown(sonnet, { key: 'ArrowRight' });
    expect(opus).toHaveFocus();
    expect(opus).toHaveAttribute('tabindex', '0');

    // ArrowDown chooses the nearest-x mark in the next landscape series (gpt-6.3-astra at $6 vs gpt-6.2-sol at $1.2).
    fireEvent.keyDown(opus, { key: 'ArrowDown' });
    expect(gptAstra).toHaveFocus();

    fireEvent.keyDown(gptAstra, { key: 'ArrowLeft' });
    expect(gptSol).toHaveFocus();

    fireEvent.keyDown(gptSol, { key: 'Enter' });
    expect(onLandscapeActivate).toHaveBeenCalledTimes(1);
    expect((onLandscapeActivate.mock.calls[0][0] as LandscapePoint).entry.canonicalModelId).toBe('gpt-6.2-sol');

    fireEvent.keyDown(gptSol, { key: ' ' });
    expect(onLandscapeActivate).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(gptSol, { key: 'Escape' });
    expect(onLandscapeDismiss).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(opus);
    expect(onLandscapeHover).toHaveBeenLastCalledWith(benchmarkEntryKey(dataset.entries[1]));
    fireEvent.mouseLeave(opus);
    expect(onLandscapeHover).toHaveBeenLastCalledWith(undefined);

    fireEvent.click(opus);
    expect(opus).toHaveFocus();
    expect(onLandscapeActivate).toHaveBeenCalledTimes(3);

    fireEvent.blur(opus);
    expect(onLandscapeFocus).toHaveBeenLastCalledWith(undefined);
  });
});

describe('Plot label placement, right-edge clamping, dense clusters, and resize behavior', () => {
  it('clamps right-edge labels inside the plot boundary and avoids overlapping labels across dense clusters', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-haiku-5.5', 0.1, 20),
      makeEntry(CLAUDE, 'claude-sonnet-5.5', 1.5, 50),
      makeEntry(CLAUDE, 'claude-opus-5.5', 1.9, 52),
      makeEntry(CLAUDE, 'claude-opus-5.6', 12, 78, { effort: 'max' }),
      makeEntry(CODEX, 'gpt-6.1-sol', 1.7, 51),
      makeEntry(CODEX, 'gpt-6.2-sol', 11.8, 76, { effort: 'xhigh' }),
    );
    const view = buildParetoView({
      benchmark: dataset,
      providers: [
        providerInput(CLAUDE, {
          minimum: cell('claude-haiku-5.5'),
          easy: cell('claude-sonnet-5.5'),
          medium: cell('claude-opus-5.5'),
          maximum: cell('claude-opus-5.6', 'max'),
        }),
        providerInput(CODEX, {
          easy: cell('gpt-6.1-sol'),
          hard: cell('gpt-6.2-sol', 'xhigh'),
        }),
      ],
    });

    render(<Plot {...defaultProps({ view })} />);
    const labels = screen.getAllByTestId('helper-pareto-label');
    expect(labels.length).toBeGreaterThanOrEqual(4);

    // Every placed label stays inside the default 600px plot width (right <= 598, top >= 1).
    const boxes = labels.map(estimateLabelBox);
    for (const box of boxes) {
      expect(box.right).toBeLessThanOrEqual(600 - 2 + 0.5);
      expect(box.top).toBeGreaterThanOrEqual(0.5);
    }

    // No two placed labels overlap each other.
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const separated = a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
        expect(separated, `labels ${i} and ${j} overlapped`).toBe(true);
      }
    }

    // Right-edge mark's label is explicitly present and kept inside right boundary.
    const rightEdgeLabel = labels.find((el) => el.getAttribute('data-label-for') === `${CLAUDE}/maximum`);
    expect(rightEdgeLabel).toBeDefined();
    expect(estimateLabelBox(rightEdgeLabel!).right).toBeLessThanOrEqual(598.5);
  });

  it('merges marks at the same spot into a single multi-line label', () => {
    const dataset = makeDataset(
      makeEntry(CLAUDE, 'claude-opus-5.5', 4, 70),
      makeEntry(CODEX, 'gpt-6.2-sol', 4.02, 70.1),
      makeEntry(CLAUDE, 'claude-haiku-5.5', 0.5, 30),
    );
    const view = buildParetoView({
      benchmark: dataset,
      providers: [
        providerInput(CLAUDE, { easy: cell('claude-haiku-5.5'), medium: cell('claude-opus-5.5') }),
        providerInput(CODEX, { medium: cell('gpt-6.2-sol') }),
      ],
    });

    render(<Plot {...defaultProps({ view })} />);
    const labels = screen.getAllByTestId('helper-pareto-label');
    expect(labels).toHaveLength(2);
    const modelLines = screen.getAllByTestId('helper-pareto-model-label').map((el) => el.textContent);
    expect(modelLines.sort()).toEqual(['gpt-6.2-sol high', 'haiku-5.5 high', 'opus-5.5 high']);
  });

  it('responds to ResizeObserver width updates, clamps below 320px, adjusts height for narrow/detailed viewports, and disconnects on unmount', () => {
    let reportWidth!: (width: number) => void;
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly callback: (entries: Array<{ contentRect: { width: number } }>) => void) {}
      observe() {
        reportWidth = (width: number) => this.callback([{ contentRect: { width } }]);
      }
      disconnect() {
        disconnect();
      }
    });

    const dataset = makeDataset(makeEntry(CLAUDE, 'claude-opus-5.5', 2, 60));
    const view = buildParetoView({
      benchmark: dataset,
      providers: [providerInput(CLAUDE, { medium: cell('claude-opus-5.5') })],
    });

    const { container, rerender, unmount } = render(<Plot {...defaultProps({ view, detailed: false })} />);
    const svg = () => container.querySelector('svg');
    // Default unmeasured width is 600 -> height 400.
    expect(svg()).toHaveAttribute('viewBox', '0 0 600 400');

    // Zero width measurements are ignored.
    act(() => { reportWidth(0); });
    expect(svg()).toHaveAttribute('viewBox', '0 0 600 400');

    // Width below MIN_WIDTH (320) clamps to 320, with non-detailed narrow height 460.
    act(() => { reportWidth(240); });
    expect(svg()).toHaveAttribute('viewBox', '0 0 320 460');

    // Switching to detailed at narrow width grows height to 560.
    rerender(<Plot {...defaultProps({ view, detailed: true })} />);
    expect(svg()).toHaveAttribute('viewBox', '0 0 320 560');

    // Wide viewport (>= 600) uses height 400 even when detailed.
    act(() => { reportWidth(840); });
    expect(svg()).toHaveAttribute('viewBox', '0 0 840 400');

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
