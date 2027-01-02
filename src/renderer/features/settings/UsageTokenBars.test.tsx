import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { UsageRollupTotals } from '../../../shared/usage-rollup.mjs';
import { ProviderShareBar, TokenLegend, TokenMixBar } from './UsageTokenBars';
import { tokenMix } from './usage-format';

function makeTotals(over: Partial<UsageRollupTotals> = {}): UsageRollupTotals {
  return {
    turns: 4,
    turnsWithoutUsage: 0,
    turnsWithoutId: 0,
    uncachedInput: 200,
    missing: {},
    sources: {},
    input: 1_000,
    cachedInput: 700,
    cacheWrite: 100,
    output: 500,
    reasoning: null,
    ...over,
  };
}

afterEach(() => {
  cleanup();
});

describe('TokenLegend', () => {
  it('returns null when rows are empty, undefined, zero-turn, or have no positive token counts', () => {
    const emptyCases: ReadonlyArray<ReadonlyArray<UsageRollupTotals | undefined>> = [
      [],
      [undefined],
      [makeTotals({ turns: 0 })],
      [makeTotals({ input: null, cachedInput: null, cacheWrite: null, output: null })],
      [makeTotals({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0 })],
    ];

    for (const rows of emptyCases) {
      const { container, unmount } = render(<TokenLegend rows={rows} />);
      expect(container).toBeEmptyDOMElement();
      expect(screen.queryByTestId('usage-token-legend')).toBeNull();
      unmount();
    }
  });

  it('lists only the token kinds used across rows, deduplicated and in canonical order', () => {
    render(
      <TokenLegend
        rows={[
          undefined,
          makeTotals({ input: 500, cachedInput: null, cacheWrite: null, output: 100 }),
          makeTotals({ input: 1_000, cachedInput: 700, cacheWrite: 100, output: 200 }),
          makeTotals({ input: 200, cachedInput: 200, cacheWrite: 0, output: 50 }),
        ]}
      />,
    );

    const legend = screen.getByRole('list', { name: 'Token types' });
    expect(legend).toHaveAttribute('data-testid', 'usage-token-legend');
    expect(within(legend).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Input (cache not broken down)',
      'Uncached input',
      'Cached input',
      'Cache write',
      'Output',
    ]);
  });

  it('omits token kinds that no row uses', () => {
    render(
      <TokenLegend
        rows={[
          makeTotals({ input: 400, cachedInput: 400, cacheWrite: null, output: null }),
        ]}
      />,
    );

    const items = within(screen.getByTestId('usage-token-legend')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual(['Cached input']);
  });
});

describe('TokenMixBar', () => {
  it('returns null when weight is zero (undefined, zero turns, all null, or all zero)', () => {
    const cases: Array<UsageRollupTotals | undefined> = [
      undefined,
      makeTotals({ turns: 0 }),
      makeTotals({ input: null, cachedInput: null, cacheWrite: null, output: null }),
      makeTotals({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0 }),
    ];

    for (const totals of cases) {
      const { container, unmount } = render(
        <TokenMixBar name="Codex" totals={totals} max={100} testId="mix-bar" />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it('renders proportional segment widths, max scaling, and accessible label with formatted counts', () => {
    // 200 uncached + 700 cached + 100 cacheWrite + 500 output = 1500 total
    const totals = makeTotals({ input: 1_000, cachedInput: 700, cacheWrite: 100, output: 500 });
    const { weight } = tokenMix(totals);

    render(<TokenMixBar name="Claude Code" totals={totals} max={weight * 2} testId="mix-claude" />);

    const bar = screen.getByRole('img', {
      name: 'Claude Code token mix: uncached input 200, cached input 700, cache write 100, output 500',
    });
    expect(bar).toHaveAttribute('data-testid', 'mix-claude');
    expect(bar).toHaveAttribute('title', bar.getAttribute('aria-label'));

    const track = bar.firstElementChild as HTMLElement;
    expect(parseFloat(track.style.width)).toBeCloseTo(50, 5);

    const segments = [...bar.querySelectorAll<HTMLElement>('[data-kind]')];
    expect(segments.map((el) => el.dataset.kind)).toEqual(['input', 'cachedInput', 'cacheWrite', 'output']);
    const widths = segments.map((el) => parseFloat(el.style.width));
    expect(widths[0]).toBeCloseTo((200 / 1_500) * 100, 5);
    expect(widths[1]).toBeCloseTo((700 / 1_500) * 100, 5);
    expect(widths[2]).toBeCloseTo((100 / 1_500) * 100, 5);
    expect(widths[3]).toBeCloseTo((500 / 1_500) * 100, 5);
    expect(widths.reduce((sum, w) => sum + w, 0)).toBeCloseTo(100, 5);
  });

  it('clamps outer bar width to 100% when max is smaller than weight', () => {
    const totals = makeTotals({ input: 1_200_000, cachedInput: 1_000_000, cacheWrite: null, output: 50_000 });
    render(<TokenMixBar name="Codex" totals={totals} max={0} testId="mix-clamped" />);

    const bar = screen.getByTestId('mix-clamped');
    expect(bar).toHaveAccessibleName(
      'Codex token mix: uncached input 200K, cached input 1M, output 50K; unknown: cache writes',
    );
    expect((bar.firstElementChild as HTMLElement).style.width).toBe('100%');
  });

  it('falls back to allInput and reports unknown fields in aria-label when cache breakdown or output is missing', () => {
    const totals = makeTotals({
      input: 2_500,
      cachedInput: null,
      cacheWrite: null,
      output: null,
    });
    render(<TokenMixBar name="Copilot" totals={totals} max={10} testId="mix-partial" />);

    const bar = screen.getByTestId('mix-partial');
    expect(bar).toHaveAccessibleName(
      'Copilot token mix: input (cache not broken down) 2.5K; unknown: cache breakdown, output',
    );
    const segments = [...bar.querySelectorAll<HTMLElement>('[data-kind]')];
    expect(segments.map((el) => el.dataset.kind)).toEqual(['allInput']);
    expect(segments[0].style.width).toBe('100%');
  });

  it('keeps segment widths finite for extremely large token counts', () => {
    const huge = makeTotals({ input: 1e308, cachedInput: 0, cacheWrite: 0, output: 1e308 });
    const { weight } = tokenMix(huge);
    render(<TokenMixBar name="Huge" totals={huge} max={weight} testId="mix-huge" />);

    const bar = screen.getByTestId('mix-huge');
    const widths = [...bar.querySelectorAll<HTMLElement>('[data-kind]')].map((el) => parseFloat(el.style.width));
    expect(widths).toEqual([50, 50]);
  });
});

describe('ProviderShareBar', () => {
  it('returns null when no provider has turns with known input or output figures', () => {
    const emptyCases = [
      [],
      [{ id: 'codex-cli', name: 'Codex' }],
      [{ id: 'codex-cli', name: 'Codex', totals: makeTotals({ turns: 0 }) }],
      [{ id: 'copilot-cli', name: 'GitHub Copilot', totals: makeTotals({ input: null, cachedInput: null, cacheWrite: null, output: null }) }],
    ];

    for (const providers of emptyCases) {
      const { container, unmount } = render(<ProviderShareBar providers={providers} />);
      expect(container).toBeEmptyDOMElement();
      expect(screen.queryByTestId('usage-provider-share')).toBeNull();
      unmount();
    }
  });

  it('formats shares with <1% rounding, 0% for reported zeros, and unknown for unreported rows', () => {
    render(
      <ProviderShareBar
        providers={[
          { id: 'claude-code', name: 'Claude Code', totals: makeTotals({ input: 9_999, cachedInput: null, cacheWrite: null, output: 0 }) },
          { id: 'codex-cli', name: 'Codex', totals: makeTotals({ input: 1, cachedInput: null, cacheWrite: null, output: 0 }) },
          { id: 'antigravity-cli', name: 'Antigravity CLI', totals: makeTotals({ input: 0, cachedInput: null, cacheWrite: null, output: 0 }) },
          { id: 'copilot-cli', name: 'GitHub Copilot', totals: makeTotals({ input: null, cachedInput: null, cacheWrite: null, output: null }) },
          { id: 'unused-cli', name: 'Unused CLI', totals: makeTotals({ turns: 0, input: 500, output: 500 }) },
        ]}
      />,
    );

    const share = screen.getByTestId('usage-provider-share');
    expect(within(share).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Claude Code 100%',
      'Codex <1%',
      'Antigravity CLI 0%',
      'GitHub Copilot unknown',
    ]);
    // Only providers with percent > 0 draw bar segments.
    const barSegments = share.querySelectorAll<HTMLElement>('[aria-hidden="true"] > div[style]');
    expect(barSegments).toHaveLength(2);
    expect(parseFloat(barSegments[0].style.width)).toBeCloseTo(99.99, 2);
    expect(parseFloat(barSegments[1].style.width)).toBeCloseTo(0.01, 2);
  });

  it('appends (partial) when input or output is missing or incomplete beyond turnsWithoutUsage', () => {
    render(
      <ProviderShareBar
        providers={[
          // Only input reported (output is null) -> partial
          { id: 'p1', name: 'Input Only', totals: makeTotals({ input: 100, cachedInput: null, cacheWrite: null, output: null }) },
          // Only output reported (input is null) -> partial
          { id: 'p2', name: 'Output Only', totals: makeTotals({ input: null, cachedInput: null, cacheWrite: null, output: 100 }) },
          // Both reported, but 1 reporting turn omitted output -> partial
          { id: 'p3', name: 'Missing Output Turn', totals: makeTotals({ input: 100, cachedInput: null, cacheWrite: null, output: 0, missing: { output: 1 } }) },
          // 1 turn reported nothing at all; all other turns reported both -> NOT partial
          { id: 'p4', name: 'Complete Reporting Turns', totals: makeTotals({ input: 100, cachedInput: null, cacheWrite: null, output: 0, turnsWithoutUsage: 1, missing: { input: 1, output: 1 } }) },
          // Unknown row should never say (partial)
          { id: 'p5', name: 'Unknown Provider', totals: makeTotals({ input: null, cachedInput: null, cacheWrite: null, output: null, missing: { input: 4, output: 4 } }) },
        ]}
      />,
    );

    const items = within(screen.getByTestId('usage-provider-share')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'Input Only 25% (partial)',
      'Output Only 25% (partial)',
      'Missing Output Turn 25% (partial)',
      'Complete Reporting Turns 25%',
      'Unknown Provider unknown',
    ]);
  });

  it('renders 0% with no bar segments when every known provider reported zero tokens', () => {
    render(
      <ProviderShareBar
        providers={[
          { id: 'claude-code', name: 'Claude Code', totals: makeTotals({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0 }) },
          { id: 'codex-cli', name: 'Codex', totals: makeTotals({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0 }) },
        ]}
      />,
    );

    const share = screen.getByTestId('usage-provider-share');
    expect(within(share).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Claude Code 0%',
      'Codex 0%',
    ]);
    expect(share.querySelectorAll('[aria-hidden="true"] > div[style]')).toHaveLength(0);
  });

  it('scales huge totals without overflow and cycles provider swatch colors past 4 providers', () => {
    const huge = makeTotals({ input: 1.7e308, cachedInput: null, cacheWrite: null, output: 1.7e308 });
    const providers = Array.from({ length: 5 }, (_, i) => ({
      id: `cli-${i}`,
      name: `CLI ${i}`,
      totals: huge,
    }));

    render(<ProviderShareBar providers={providers} />);

    const share = screen.getByTestId('usage-provider-share');
    const items = within(share).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'CLI 0 20%',
      'CLI 1 20%',
      'CLI 2 20%',
      'CLI 3 20%',
      'CLI 4 20%',
    ]);
    const barSegments = [...share.querySelectorAll<HTMLElement>('[aria-hidden="true"] > div[style]')];
    expect(barSegments).toHaveLength(5);
    for (const seg of barSegments) {
      expect(parseFloat(seg.style.width)).toBeCloseTo(20, 5);
    }
    // 5th provider wraps back to the first color (bg-ctp-blue).
    expect(barSegments[0].className).toBe(barSegments[4].className);
  });
});
