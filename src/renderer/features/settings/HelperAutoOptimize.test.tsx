import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUNDLED_BENCHMARK_CATALOG,
  type AutoOptimizeChange,
  type AutoOptimizeProposal,
  type BenchmarkEntry,
  type PlottableEntry,
} from '../../../shared/helper-benchmarks';
import type { AutoLevel, PresetCellView, ProviderRoutingView } from '../../../shared/helper-routing';
import { AUTO_OPTIMIZE_PENDING, AutoOptimizeControls, useAutoOptimize } from './HelperAutoOptimize';

type Eligible = Extract<ProviderRoutingView, { autoEligible: true }>;

const cell = (
  model: string,
  effort: string | null = 'high',
  extra: Partial<PresetCellView> = {},
): PresetCellView => ({
  effective: { model, effort },
  builtin: { model, effort },
  custom: null,
  state: 'valid',
  source: 'builtin',
  editable: true,
  ...extra,
});

function makeEligibleProvider(
  models: Eligible['choices']['models'],
  cells: Partial<Eligible['cells']>,
  extra: Partial<Eligible> = {},
): Eligible {
  const fallback = cell(models[0]?.id ?? 'unknown', models[0]?.efforts[0] ?? null);
  return {
    autoEligible: true,
    autoCandidate: true,
    choices: { models, asOf: '2027-01-01T00:00:00.000Z', source: 'live' },
    quota: { state: 'unknown', source: 'none', asOf: null },
    cells: {
      minimum: fallback,
      easy: fallback,
      medium: fallback,
      hard: fallback,
      maximum: fallback,
      ...cells,
    },
    ...extra,
  };
}

function makePlottableEntry(
  provider: BenchmarkEntry['provider'],
  canonicalModelId: string,
  effort: string,
  costUsdPerTask: number,
  successRatePct: number,
): PlottableEntry {
  return {
    provider,
    canonicalModelId,
    aliases: [],
    modelFamily: canonicalModelId,
    modelVersion: '1',
    effort,
    isDefaultEffort: false,
    harness: 'Shared harness',
    costUsdPerTask,
    successRatePct,
    uncertaintyPct: null,
    costBasis: 'measured-api-equivalent',
    sourceUrl: 'https://example.test/bench',
    notes: '',
  };
}

function Harness({
  providers,
  scope,
  disabled,
  busy = false,
  error = null,
  onApply = vi.fn(),
  onOptimizeSnapshot,
}: {
  providers: Readonly<Record<string, ProviderRoutingView>> | undefined;
  scope?: string;
  disabled?: boolean;
  busy?: boolean;
  error?: string | null;
  onApply?: () => void;
  onOptimizeSnapshot?: (value: ReturnType<typeof useAutoOptimize>) => void;
}) {
  const optimize = useAutoOptimize(providers, scope);
  onOptimizeSnapshot?.(optimize);
  return (
    <div>
      <button type="button" onClick={() => optimize.setBenchmarkId('swe-bench-verified-mini')}>
        Switch to SWE-bench
      </button>
      <button type="button" onClick={() => optimize.setBenchmarkId('non-existent-benchmark')}>
        Switch to unknown
      </button>
      <AutoOptimizeControls
        optimize={optimize}
        disabled={disabled}
        busy={busy}
        error={error}
        onApply={onApply}
      />
    </div>
  );
}

const CODEX_FRONTIER_MODELS: Eligible['choices']['models'] = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high', 'max'] },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['high'] },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('HelperAutoOptimize', () => {
  it('exports the pending preview banner copy', () => {
    expect(AUTO_OPTIMIZE_PENDING).toBe('Previewing Auto-optimize. Nothing is saved yet.');
  });

  it('disables Auto-optimize when providers are missing or none have benchmarked live models', () => {
    let latest!: ReturnType<typeof useAutoOptimize>;
    const { rerender } = render(
      <Harness providers={undefined} onOptimizeSnapshot={(o) => { latest = o; }} />,
    );
    expect(latest.canOptimize).toBe(false);
    expect(latest.hasSuggestion).toBe(false);
    expect(latest.proposal).toBeUndefined();
    expect(latest.preview).toBeUndefined();
    expect(screen.getByText('Turn on a CLI with benchmarked models to use Auto-optimize.')).toBeInTheDocument();
    expect(screen.getByTestId('helper-optimize')).toBeDisabled();
    expect(screen.getByTestId('helper-optimize')).toHaveAttribute('aria-expanded', 'false');

    rerender(
      <Harness
        providers={{
          'codex-cli': makeEligibleProvider(
            [{ id: 'unbenchmarked-model', label: 'Unbenchmarked', efforts: ['high'] }],
            {},
          ),
        }}
        onOptimizeSnapshot={(o) => { latest = o; }}
      />,
    );
    expect(latest.canOptimize).toBe(false);
    expect(screen.getByTestId('helper-optimize')).toBeDisabled();
  });

  it('opens a proposal preview with before/after rows, moves focus, supports Escape and Cancel, and invokes onApply', () => {
    const onApply = vi.fn();
    let latest!: ReturnType<typeof useAutoOptimize>;
    // All tiers start at the expensive/high-end option so cheaper tiers are proposed to change.
    const providers: Record<string, ProviderRoutingView> = {
      'codex-cli': makeEligibleProvider(CODEX_FRONTIER_MODELS, {
        minimum: cell('gpt-6.1-sol', 'high'),
        easy: cell('gpt-6.1-sol', 'high'),
        medium: cell('gpt-6.1-sol', 'high'),
        hard: cell('gpt-6.1-sol', 'high'),
        maximum: cell('gpt-6.1-sol', 'high'),
      }),
    };

    render(<Harness providers={providers} onApply={onApply} onOptimizeSnapshot={(o) => { latest = o; }} />);
    const trigger = screen.getByTestId('helper-optimize');
    expect(trigger).toBeEnabled();
    expect(latest.canOptimize).toBe(true);
    expect(latest.hasSuggestion).toBe(true);
    expect(latest.preview).toBeUndefined();

    fireEvent.click(trigger);

    const previewRegion = screen.getByTestId('helper-optimize-preview');
    expect(previewRegion).toBeInTheDocument();
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(within(previewRegion).getByRole('heading', { name: 'Review Auto-optimize changes' }));
    expect(latest.preview?.['codex-cli']).toBeDefined();
    expect(previewRegion).toHaveTextContent(`${BUNDLED_BENCHMARK_CATALOG.benchmarks[0].name} ${BUNDLED_BENCHMARK_CATALOG.benchmarks[0].version}.`);
    expect(previewRegion).toHaveTextContent('Nothing is saved until you apply.');
    expect(screen.getByTestId('helper-optimize-codex-cli-minimum')).toHaveTextContent('gpt-6.1-sol · high');
    expect(screen.getByTestId('helper-optimize-codex-cli-minimum')).toHaveTextContent('gpt-6-luna · low');

    fireEvent.click(screen.getByTestId('helper-optimize-apply'));
    expect(onApply).toHaveBeenCalledTimes(1);

    // Escape closes when not busy and restores focus to trigger button.
    fireEvent.keyDown(previewRegion, { key: 'Escape' });
    expect(screen.queryByTestId('helper-optimize-preview')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    // Re-open and close with Cancel.
    fireEvent.click(trigger);
    expect(screen.getByTestId('helper-optimize-preview')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('helper-optimize-cancel'));
    expect(screen.queryByTestId('helper-optimize-preview')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);
  });

  it('scopes proposals to a single provider when scope matches and falls back to all providers when scope is absent', () => {
    let latest!: ReturnType<typeof useAutoOptimize>;
    const providers: Record<string, ProviderRoutingView> = {
      'codex-cli': makeEligibleProvider(CODEX_FRONTIER_MODELS, {
        minimum: cell('gpt-6.1-sol', 'high'),
        easy: cell('gpt-6.1-sol', 'high'),
        medium: cell('gpt-6.1-sol', 'high'),
        hard: cell('gpt-6.1-sol', 'high'),
        maximum: cell('gpt-6.1-sol', 'high'),
      }),
      'claude-code': makeEligibleProvider(
        [{ id: 'claude-haiku-5.5', label: 'Haiku', efforts: ['high'] }],
        {},
        { enabled: false },
      ),
    };

    const { rerender } = render(
      <Harness providers={providers} scope="codex-cli" onOptimizeSnapshot={(o) => { latest = o; }} />,
    );
    fireEvent.click(screen.getByTestId('helper-optimize'));
    expect(latest.proposal?.providers.map((p) => p.provider)).toEqual(['codex-cli']);
    expect(latest.proposal?.ineligibleProviders).toEqual([]);

    // Non-matching scope falls back to evaluating all providers.
    rerender(<Harness providers={providers} scope="unknown-cli" onOptimizeSnapshot={(o) => { latest = o; }} />);
    expect(latest.proposal?.ineligibleProviders).toEqual([{ provider: 'claude-code', reason: 'inactive' }]);
  });

  it('falls back to the first benchmark for unknown benchmarkId and handles switching to a benchmark with no matching models', () => {
    let latest!: ReturnType<typeof useAutoOptimize>;
    const providers: Record<string, ProviderRoutingView> = {
      'codex-cli': makeEligibleProvider(CODEX_FRONTIER_MODELS, {}),
    };

    render(<Harness providers={providers} onOptimizeSnapshot={(o) => { latest = o; }} />);
    fireEvent.click(screen.getByTestId('helper-optimize'));

    // Switching to SWE-bench where gpt-6-luna / gpt-6.1-sol have no entries shows empty-results copy.
    fireEvent.click(screen.getByRole('button', { name: 'Switch to SWE-bench' }));
    expect(latest.benchmark.id).toBe('swe-bench-verified-mini');
    expect(screen.getByTestId('helper-optimize-preview')).toHaveTextContent(
      'It has no results for the models your CLIs offer, so there is nothing to suggest. Try another benchmark.',
    );
    expect(screen.getByTestId('helper-optimize-notes')).toHaveTextContent(
      'Not benchmarked here, so left unchanged: Codex.',
    );
    expect(screen.getByTestId('helper-optimize-apply')).toBeDisabled();

    // Unknown benchmark ID falls back cleanly to benchmarks[0].
    fireEvent.click(screen.getByRole('button', { name: 'Switch to unknown' }));
    expect(latest.benchmark.id).toBe(BUNDLED_BENCHMARK_CATALOG.benchmarks[0].id);
  });

  it('respects disabled, busy, Escape suppression while busy, and displays error alerts', () => {
    const onApply = vi.fn();
    const providers: Record<string, ProviderRoutingView> = {
      'codex-cli': makeEligibleProvider(CODEX_FRONTIER_MODELS, {
        minimum: cell('gpt-6.1-sol', 'high'),
      }),
    };

    const { rerender } = render(<Harness providers={providers} disabled onApply={onApply} />);
    expect(screen.getByTestId('helper-optimize')).toBeDisabled();

    rerender(<Harness providers={providers} onApply={onApply} />);
    fireEvent.click(screen.getByTestId('helper-optimize'));

    rerender(<Harness providers={providers} busy error="Could not save presets." onApply={onApply} />);
    expect(screen.getByTestId('helper-optimize-apply')).toBeDisabled();
    expect(screen.getByTestId('helper-optimize-cancel')).toBeDisabled();
    expect(screen.getByTestId('helper-presets-error')).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('helper-presets-error')).toHaveTextContent('Could not save presets.');

    // Escape must not close the preview while an apply is in flight.
    fireEvent.keyDown(screen.getByTestId('helper-optimize-preview'), { key: 'Escape' });
    expect(screen.getByTestId('helper-optimize-preview')).toBeInTheDocument();
  });

  it('renders already-optimal copy, all ineligible reasons, and every ChangeRow formatting branch', () => {
    const benchmark = BUNDLED_BENCHMARK_CATALOG.benchmarks[0];
    const setOpen = vi.fn();
    const makeOptimize = (proposal: AutoOptimizeProposal): ReturnType<typeof useAutoOptimize> => ({
      open: true,
      setOpen,
      benchmark,
      benchmarkId: benchmark.id,
      setBenchmarkId: vi.fn(),
      proposal,
      preview: undefined,
      canOptimize: true,
      hasSuggestion: proposal.hasChanges,
    });

    const alreadyOptimal: AutoOptimizeProposal = {
      benchmarkId: benchmark.id,
      providers: [{ provider: 'codex-cli', cells: {}, changes: [], skipped: [] }],
      unchangedProviders: ['codex-cli'],
      unbenchmarkedProviders: ['copilot-cli'],
      ineligibleProviders: [
        { provider: 'claude-code', reason: 'inactive' },
        { provider: 'antigravity-cli', reason: 'not_editable' },
        { provider: 'custom-cli', reason: 'no_live_models' },
      ],
      hasChanges: false,
    };

    const { rerender } = render(
      <AutoOptimizeControls optimize={makeOptimize(alreadyOptimal)} busy={false} onApply={vi.fn()} />,
    );
    expect(screen.getByTestId('helper-optimize-preview')).toHaveTextContent(
      'These presets already match the suggestion, so there is nothing to change.',
    );
    expect(screen.getByTestId('helper-optimize-apply')).toBeDisabled();
    const notes = screen.getByTestId('helper-optimize-notes');
    expect(notes).toHaveTextContent('Already optimal: Codex.');
    expect(notes).toHaveTextContent('Not benchmarked here, so left unchanged: Copilot.');
    expect(notes).toHaveTextContent('Left unchanged: Claude Code, because it’s turned off or not available.');
    expect(notes).toHaveTextContent('Left unchanged: Antigravity, because its presets can’t be edited here.');
    expect(notes).toHaveTextContent('Left unchanged: custom-cli, because its live model list isn’t available.');

    // Exercise positive, negative, zero (±), and null deltas, null before, follows, and keepsCurrent.
    const beforeEntry = makePlottableEntry('codex-cli', 'gpt-a', 'medium', 2.0, 50);
    const afterHigher = makePlottableEntry('codex-cli', 'gpt-b', 'high', 3.5, 65);
    const afterLower = makePlottableEntry('codex-cli', 'gpt-c', 'low', 0.5, 40);
    const afterFlat = makePlottableEntry('codex-cli', 'gpt-d', 'medium', 2.0, 50);

    const changes: AutoOptimizeChange[] = [
      {
        tier: 'minimum' as AutoLevel,
        before: null,
        after: { model: 'gpt-c', effort: null },
        beforeEntry: null,
        afterEntry: afterLower,
        costDeltaUsd: null,
        scoreDeltaPp: null,
        follows: 'easy',
        keepsCurrent: false,
      },
      {
        tier: 'medium' as AutoLevel,
        before: { model: 'gpt-a', effort: 'medium' },
        after: { model: 'gpt-b', effort: 'high' },
        beforeEntry,
        afterEntry: afterHigher,
        costDeltaUsd: 1.5,
        scoreDeltaPp: 15,
        follows: null,
        keepsCurrent: false,
      },
      {
        tier: 'hard' as AutoLevel,
        before: { model: 'gpt-a', effort: 'medium' },
        after: { model: 'gpt-c', effort: 'low' },
        beforeEntry,
        afterEntry: afterLower,
        costDeltaUsd: -1.5,
        scoreDeltaPp: -10,
        follows: null,
        keepsCurrent: false,
      },
      {
        tier: 'maximum' as AutoLevel,
        before: { model: 'gpt-a', effort: 'medium' },
        after: { model: 'gpt-d', effort: 'medium' },
        beforeEntry,
        afterEntry: afterFlat,
        costDeltaUsd: 0,
        scoreDeltaPp: 0,
        follows: null,
        keepsCurrent: true,
      },
    ];

    const withAllChangeShapes: AutoOptimizeProposal = {
      benchmarkId: benchmark.id,
      providers: [{ provider: 'codex-cli', cells: {}, changes, skipped: [] }],
      unchangedProviders: [],
      unbenchmarkedProviders: [],
      ineligibleProviders: [],
      hasChanges: true,
    };

    rerender(
      <AutoOptimizeControls optimize={makeOptimize(withAllChangeShapes)} busy={false} onApply={vi.fn()} />,
    );

    const minRow = screen.getByTestId('helper-optimize-codex-cli-minimum');
    expect(minRow).toHaveTextContent('Minimum: Unavailable');
    expect(minRow).toHaveTextContent('gpt-c · CLI default effort');
    expect(minRow).toHaveTextContent('Still follows Easy.');
    expect(minRow).not.toHaveTextContent('pp)');

    const medRow = screen.getByTestId('helper-optimize-codex-cli-medium');
    expect(medRow).toHaveTextContent('(+15 pp)');
    expect(medRow).toHaveTextContent('(+$1.50)');

    const hardRow = screen.getByTestId('helper-optimize-codex-cli-hard');
    expect(hardRow).toHaveTextContent('(−10 pp)');
    expect(hardRow).toHaveTextContent('(−$1.50)');

    const maxRow = screen.getByTestId('helper-optimize-codex-cli-maximum');
    expect(maxRow).toHaveTextContent('(±0 pp)');
    expect(maxRow).toHaveTextContent('(±$0.00)');
    expect(maxRow).toHaveTextContent(
      'Keeps this model, saved as its own choice instead of following another tier.',
    );
  });
});
