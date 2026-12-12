import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { QuotaView } from '../../../shared/helper-routing';
import type { UsageSummary, UsageSummaryProvider } from '../../../shared/usage-summary';
import { PROVIDER_DESCRIPTORS } from '../../../shared/providers/descriptors';
import { rollupUsage } from '../../../shared/usage-rollup.mjs';
import { USAGE_QUOTA_CACHE_KEY } from './usage-quota-cache';
import { UsageSettingsView } from './UsageSettingsView';

const base: UsageSummary = {
  days: 1, since: '2026-11-24', noLines: false, linesRecorded: true, otherProviders: [],
  providers: [
    { id: 'codex-cli', name: 'Codex', quotaKind: 'reader', quota: { state: 'known', source: 'cli_query', asOf: null, limitingWindow: 'weekly', weekly: { usedPercent: 40, resetsAt: null } },
      usage: { turns: 3, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 10, missing: {}, sources: {}, input: 100, cachedInput: 90, cacheWrite: null, output: 5, reasoning: null } },
    { id: 'copilot-cli', name: 'GitHub Copilot', quotaKind: 'unknown' },
  ],
  roles: [{ role: 'helper', turns: 3, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 10, missing: {}, sources: {}, input: 100, cachedInput: 90, cacheWrite: null, output: 5, reasoning: null }],
};

function mount(get: (days: number, options?: { refreshQuota: true }) => Promise<UsageSummary>) {
  (window as unknown as { clubhouse: unknown }).clubhouse = { app: { getUsageSummary: vi.fn(get) } };
  render(<UsageSettingsView />);
  return (window as unknown as { clubhouse: { app: { getUsageSummary: ReturnType<typeof vi.fn> } } }).clubhouse.app.getUsageSummary;
}

// The view saves shown quotas in a passive effect that can run after a test's
// last assertion. Unmount first so that save lands before the clear, and start
// each test from an empty cache so no earlier reading seeds it.
beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { clubhouse?: unknown }).clubhouse;
  localStorage.clear();
});

describe('UsageSettingsView', () => {
  it('lists each provider’s limit and tokens, with unknown shown as unknown', async () => {
    mount(async () => base);
    await screen.findByText('60% remaining');
    expect(screen.getByTestId('usage-quota-codex-cli').textContent).toContain('Weekly60% remaining');
    expect(screen.getByTestId('usage-quota-copilot-cli').textContent).toContain('unknown');
    expect(screen.getByTestId('usage-quota-copilot-cli').textContent).not.toMatch(/%/);
    expect(screen.getByTestId('usage-tokens-codex-cli').textContent).toContain('3 turns, 100 input, 90 cached input, cache writes not reported, 5 output, reasoning not reported');
    expect(screen.getByTestId('usage-tokens-copilot-cli').textContent).toContain('Tokens not reported. No usage logged.');
    expect(screen.getByTestId('usage-tokens-copilot-cli').textContent).toContain('Terminal usage is unsupported.');
    expect(screen.getByTestId('usage-role-helper').textContent).toContain('Helpers');
  });

  it('asks again for the last 7 days', async () => {
    const get = mount(async (days) => ({ ...base, days: days as 1 | 7 }));
    await screen.findByText('60% remaining');
    fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
    await waitFor(() => expect(get).toHaveBeenLastCalledWith(7));
    // Opening asks each CLI again once; changing the period doesn't.
    expect(get.mock.calls.filter((call) => call[1])).toEqual([[1, { refreshQuota: true }]]);
    expect(screen.getByRole('option', { name: 'Today (UTC)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Last 7 days (UTC)' })).toBeInTheDocument();
    expect(await screen.findByText('Since 2026-11-24 (UTC)')).toBeInTheDocument();
  });

  it('says no usage was recorded, and why, instead of showing zeros', async () => {
    mount(async () => ({ ...base, noLines: true, linesRecorded: false, roles: [], providers: base.providers.map(({ usage: _u, ...p }) => p) }));
    expect((await screen.findByTestId('usage-no-lines')).textContent).toContain('Usage is recorded while Logging is on');
    expect(screen.getByTestId('usage-tokens-codex-cli')).toHaveTextContent('Tokens not reported. No usage logged. Usage logging is off.');
    expect(screen.queryByTestId('usage-role-helper')).toBeNull();
  });

  describe('selected period', () => {
    const tokens = () => screen.getByTestId('usage-tokens-codex-cli');
    const sevenDays: UsageSummary = { ...base, days: 7, since: '2026-11-18', providers: [{
      ...base.providers[0], usage: { ...base.providers[0].usage!, input: 700 },
    }] };
    const expectTodayHidden = () => {
      expect(screen.getByTestId('usage-period')).toHaveValue('7');
      expect(tokens()).not.toHaveTextContent('100 input');
      expect(screen.queryByTestId('usage-role-helper')).not.toBeInTheDocument();
      expect(screen.queryByText('Since 2026-11-24 (UTC)')).not.toBeInTheDocument();
    };

    it('hides Today immediately while the 7-day summary is pending', async () => {
      let answer!: (summary: UsageSummary) => void;
      mount((days) => days === 1 ? Promise.resolve(base) : new Promise<UsageSummary>((resolve) => { answer = resolve; }));
      await waitFor(() => expect(tokens()).toHaveTextContent('100 input'));
      fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
      expectTodayHidden();
      expect(tokens()).toHaveTextContent('Reading…');
      await act(async () => { answer(sevenDays); });
      expect(tokens()).toHaveTextContent('700 input');
      expect(screen.getByText('Since 2026-11-18 (UTC)')).toBeInTheDocument();
    });

    it('keeps Today hidden after the 7-day read rejects and during Refresh', async () => {
      let reject!: (error: Error) => void;
      mount((days) => days === 1 ? Promise.resolve(base) : new Promise<UsageSummary>((_resolve, fail) => { reject = fail; }));
      await waitFor(() => expect(tokens()).toHaveTextContent('100 input'));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
      fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
      expectTodayHidden();
      await act(async () => { reject(new Error('Unavailable')); });
      expectTodayHidden();
      expect(screen.getByRole('alert')).toHaveTextContent('Unavailable');
      expect(tokens()).toHaveTextContent('Tokens not reported. Usage could not be read.');
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expectTodayHidden();
      expect(tokens()).toHaveTextContent('Reading…');
    });

    it('ignores an obsolete period response after switching back to Today', async () => {
      const answers: Array<(summary: UsageSummary) => void> = [];
      let firstToday = true;
      mount((days, options) => {
        if (options) return Promise.resolve(base);
        if (days === 1 && firstToday) { firstToday = false; return Promise.resolve(base); }
        return new Promise<UsageSummary>((resolve) => { answers.push(resolve); });
      });
      await waitFor(() => expect(tokens()).toHaveTextContent('100 input'));
      fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
      expectTodayHidden();
      fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '1' } });
      await act(async () => { answers[0](sevenDays); });
      expect(screen.getByTestId('usage-period')).toHaveValue('1');
      expect(tokens()).not.toHaveTextContent('700 input');
      expect(screen.queryByText('Since 2026-11-18 (UTC)')).not.toBeInTheDocument();
      await act(async () => { answers[1]({ ...base, providers: [{ ...base.providers[0], usage: { ...base.providers[0].usage!, input: 150 } }] }); });
      expect(tokens()).toHaveTextContent('150 input');
      expect(screen.getByText('Since 2026-11-24 (UTC)')).toBeInTheDocument();
    });
  });

  describe('provider visibility', () => {
    const providers = Object.values(PROVIDER_DESCRIPTORS);
    const cases = [
      { name: 'zero lines', lines: [], expected: 'Tokens not reported. No usage logged.' },
      { name: 'only another provider logged', lines: [{ provider: 'codex-cli', input: 10, output: 2 }], expected: 'Tokens not reported. No usage logged.' },
      { name: 'turns without token fields', lines: [{ provider: 'antigravity-cli' }], expected: '1 turn, input not reported' },
      { name: 'unsupported terminal runs', lines: [
        { provider: 'antigravity-cli', driver: 'terminal', coverage: 'not_supported' },
        { provider: 'copilot-cli', driver: 'terminal', coverage: 'not_supported' },
      ], expected: 'Terminal usage is unsupported.' },
      { name: 'reported zero stays zero', lines: [{ provider: 'antigravity-cli', input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 }], expected: '1 turn, 0 input, 0 cached input, 0 cache writes, 0 output, 0 reasoning' },
    ];

    it('shows every descriptor before the summary is available', () => {
      mount(() => new Promise<UsageSummary>(() => {}));
      expect(screen.getAllByTestId(/^usage-tokens-/)).toHaveLength(providers.length);
      for (const provider of providers) expect(screen.getByTestId(`usage-tokens-${provider.id}`)).toHaveTextContent('Reading…');
    });

    it.each(cases)('keeps every provider visible with $name', async ({ lines, expected }) => {
      const rollup = rollupUsage(lines.map((meta, i) => ({
        ns: 'core:usage', msg: 'Usage turn', ts: '2026-11-24T12:00:00.000Z',
        meta: { agentId: 'a', sessionId: 's', turnId: `turn-${i}`, ...meta },
      })), { groupBy: ['provider'] });
      const summary: UsageSummary = {
        ...base, noLines: rollup.noLines, roles: [],
        providers: providers.map((provider) => ({
          id: provider.id, name: provider.displayName, quotaKind: provider.helperRouting.quota,
          usage: rollup.rows.find((row) => row.provider === provider.id),
        })),
      };
      mount(async () => summary);
      await waitFor(() => expect(screen.getByTestId('usage-tokens-antigravity-cli')).toHaveTextContent(expected));
      expect(screen.getAllByTestId(/^usage-tokens-/)).toHaveLength(providers.length);
      for (const provider of providers) {
        const row = screen.getByTestId(`usage-tokens-${provider.id}`);
        expect(row).toHaveTextContent(provider.displayName);
        if (!lines.some((line) => line.provider === provider.id)) {
          expect(row).toHaveTextContent('Tokens not reported. No usage logged.');
          expect(row.textContent).not.toMatch(/\b0 (?:input|output|cache writes|reasoning)\b/);
        }
      }
      for (const id of ['antigravity-cli', 'copilot-cli']) expect(screen.getByTestId(`usage-tokens-${id}`)).toHaveTextContent('Terminal usage is unsupported.');
      if (lines.some((line) => line.provider === 'codex-cli')) expect(screen.getByTestId('usage-tokens-codex-cli')).toHaveTextContent('10 input');
    });

    it('shows partial token subtotals and cache writes', async () => {
      mount(async () => ({ ...base, providers: [{ ...base.providers[0], usage: {
        ...base.providers[0].usage!, cacheWrite: 7, missing: { input: 1, cacheWrite: 2 },
      } }] }));
      const row = await screen.findByText(/100 input \(partial\)/);
      expect(row).toHaveTextContent('7 cache writes (partial)');
      expect(row).toHaveTextContent('5 output');
      expect(row).not.toHaveTextContent('5 output (partial)');
    });
  });

  it('refreshes tokens for the selected UTC period as well as plan limits', async () => {
    let updated = false;
    const answers: Array<() => void> = [];
    const get = mount((days) => {
      const response = { ...base, days: days as 1 | 7, providers: [{ ...base.providers[0],
        quota: { state: 'known' as const, source: 'cli_query' as const, asOf: new Date().toISOString(), weekly: { usedPercent: updated ? 20 : 40, resetsAt: null } },
        usage: { ...base.providers[0].usage!, input: updated ? 250 : 100, cacheWrite: updated ? 15 : null },
      }] };
      return updated ? new Promise<UsageSummary>((resolve) => { answers.push(() => resolve(response)); }) : Promise.resolve(response);
    });
    await waitFor(() => expect(screen.getByTestId('usage-tokens-codex-cli')).toHaveTextContent('3 turns, 100 input'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
    await waitFor(() => expect(get).toHaveBeenLastCalledWith(7));
    updated = true;
    get.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(get.mock.calls).toEqual(expect.arrayContaining([[1, { refreshQuota: true }], [7]]));
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    await act(async () => { for (const answer of answers) answer(); });
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('80% remaining');
    expect(screen.getByTestId('usage-tokens-codex-cli')).toHaveTextContent('250 input, 90 cached input, 15 cache writes');
    expect(screen.getByTestId('usage-period')).toHaveValue('7');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  describe('plan limits', () => {
    const MIN = 60_000;
    const iso = (fromNow: number) => new Date(Date.now() + fromNow).toISOString();
    const codex = (used: number, over: Partial<QuotaView> = {}, extra: Partial<UsageSummaryProvider> = {}): UsageSummary => ({
      ...base,
      providers: [
        { id: 'codex-cli', name: 'Codex', quotaKind: 'reader', quota: { state: 'known', source: 'cli_query', asOf: iso(0), weekly: { usedPercent: used, resetsAt: iso(2 * 86_400_000) }, ...over }, ...extra },
        base.providers[1],
      ],
    });
    const failed = (): UsageSummary => codex(0, { state: 'unknown', unknownReason: 'read_failed', asOf: null, weekly: null });
    const seed = (used: number, ago: number) => localStorage.setItem(USAGE_QUOTA_CACHE_KEY, JSON.stringify({
      'codex-cli': { asOf: iso(-ago), latest: iso(-ago), bars: [{ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', windowMs: 7 * 86_400_000, usedPercent: used, resetsAt: iso(2 * 86_400_000), asOf: iso(-ago) }] },
    }));
    const row = () => screen.getByTestId('usage-quota-codex-cli');

    it('draws a bar with a pace marker, its reset and text for both', async () => {
      mount(async () => codex(40, {}, { projections: { weekly: [{ lookback: '24h', newestAt: Date.now(), outcome: 'left', leftPercent: 20 }] } }));
      const meter = await screen.findByRole('meter', { name: 'Codex weekly limit' });
      expect(meter).toHaveAttribute('aria-valuenow', '60');
      expect(meter).toHaveAttribute('aria-valuetext', '60% remaining');
      expect(screen.getByTestId('usage-bar-fill')).toHaveStyle({ width: '60%' });
      expect(parseFloat(screen.getByTestId('usage-bar-pace').style.left)).toBeCloseTo((2 / 7) * 100, 0);
      expect(row().textContent).toContain('Even pace would be 29% remaining by now');
      expect(row().textContent).toMatch(/Resets \w{3}/);
      expect(row().textContent).toContain('At the last 24 hours’ rate, ~20% left at reset');
      expect(row().textContent).not.toContain('5-hour');
    });

    it('has no pace marker for a window of unknown length', async () => {
      mount(async () => codex(0, { weekly: null, otherWindows: [{ usedPercent: 12, resetsAt: iso(86_400_000) }] }));
      await screen.findByText('88% remaining');
      expect(screen.queryByTestId('usage-bar-pace')).toBeNull();
      expect(row().textContent).not.toContain('Even pace');
    });

    it('lists every provider before anything is read, GitHub Copilot last', () => {
      mount(() => new Promise<UsageSummary>(() => {}));
      expect(screen.getAllByTestId(/^usage-quota-/).map((el) => el.getAttribute('data-testid'))).toEqual(
        ['usage-quota-claude-code', 'usage-quota-codex-cli', 'usage-quota-antigravity-cli', 'usage-quota-copilot-cli']);
      expect(row().textContent).toContain('Reading…');
      expect(screen.getByTestId('usage-quota-copilot-cli').textContent).toBe('GitHub Copilotunknown');
    });

    it('opens with the last readings and their age, then replaces them with the refreshed ones', async () => {
      seed(25, 2 * MIN + 5_000);
      let answer!: (summary: UsageSummary) => void;
      mount((_days, options) => options ? new Promise<UsageSummary>((resolve) => { answer = resolve; }) : new Promise<UsageSummary>(() => {}));
      expect(row().textContent).toContain('75% remaining');
      expect(row().textContent).toContain('as of 2m ago');
      expect(screen.getByRole('status').textContent).toBe('Refreshing…');
      await act(async () => { answer(codex(31)); });
      expect(row().textContent).toContain('69% remaining');
      expect(row().textContent).toContain('as of just now');
      expect(screen.queryByRole('status')).toBeNull();
      expect(localStorage.getItem(USAGE_QUOTA_CACHE_KEY)).toContain('"usedPercent":31');
    });

    it('keeps the last readings, and says so, when they can’t be refreshed', async () => {
      seed(25, 3 * 60 * MIN);
      mount(async () => failed());
      await waitFor(() => expect(row().textContent).toContain('couldn’t refresh'));
      expect(row().textContent).toContain('75% remaining');
      expect(row().textContent).toContain('as of 3h ago');
    });

    it('retries a missed refresh without reopening the page and replaces the old reading', async () => {
      seed(100, 3 * 60 * MIN);
      let recovered = false;
      mount(async (_days, options) => options ? recovered ? codex(20) : failed() : new Promise<UsageSummary>(() => {}));
      await waitFor(() => expect(row().textContent).toContain('couldn’t refresh'));
      expect(row().textContent).toContain('as of 3h ago');
      recovered = true;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      await waitFor(() => expect(row().textContent).toContain('80% remaining'));
      expect(row().textContent).not.toContain('couldn’t refresh');
      expect(row().textContent).toContain('as of just now');
    });

    it('keeps the visible bars and failure warning when a late summary repeats the cached reading', async () => {
      const cachedAt = iso(-3 * 60 * MIN - 5_000);
      seed(25, 3 * 60 * MIN + 5_000);
      let answer!: (summary: UsageSummary) => void;
      mount((_days, options) => options ? Promise.resolve(failed()) : new Promise<UsageSummary>((resolve) => { answer = resolve; }));
      await waitFor(() => expect(row().textContent).toContain('couldn’t refresh'));
      await act(async () => { answer(codex(25, { asOf: cachedAt })); });
      expect(row().textContent).toContain('75% remaining');
      expect(row().textContent).toContain('as of 3h ago');
      expect(row().textContent).toContain('couldn’t refresh');
    });

    it('keeps the last readings when the read itself throws', async () => {
      seed(25, 3 * 60 * MIN);
      mount(async () => { throw new Error('gone'); });
      await waitFor(() => expect(row().textContent).toContain('couldn’t refresh'));
      expect(row().textContent).toContain('75% remaining');
    });

    it('forgets the last readings for a login that has no plan limits', async () => {
      seed(25, 3 * 60 * MIN);
      mount(async () => codex(0, { state: 'unknown', unknownReason: 'not_applicable', weekly: undefined }));
      await waitFor(() => expect(row().textContent).toBe('Codexunknown'));
      await waitFor(() => expect(localStorage.getItem(USAGE_QUOTA_CACHE_KEY)).toBe('{}'));
    });

    it('saves window numbers and times only', async () => {
      mount(async () => codex(31, { source: 'session_event' }, { projections: { weekly: [{ lookback: '2h', newestAt: Date.now(), outcome: 'left', leftPercent: 60 }] } }));
      await screen.findByText('69% remaining');
      await waitFor(() => expect(localStorage.getItem(USAGE_QUOTA_CACHE_KEY)).toContain('"usedPercent":31'));
      const saved = JSON.parse(localStorage.getItem(USAGE_QUOTA_CACHE_KEY)!) as Record<string, { bars: object[] }>;
      expect(Object.keys(saved)).toEqual(['codex-cli']);
      expect(Object.keys(saved['codex-cli']).sort()).toEqual(['asOf', 'bars', 'latest']);
      expect(Object.keys(saved['codex-cli'].bars[0]).sort()).toEqual(['asOf', 'key', 'label', 'limitName', 'resetsAt', 'usedPercent', 'windowMs']);
    });

    it.each<[string, () => UsageSummary]>([
      ['says there are no plan limits', () => codex(0, { state: 'unknown', unknownReason: 'not_applicable', asOf: iso(-10 * MIN), weekly: undefined })],
      ['has an older reading', () => codex(12, { asOf: iso(-10 * MIN) })],
    ])('keeps the refreshed reading when a late older answer %s', async (_name, older) => {
      const answers: Array<(summary: UsageSummary) => void> = [];
      mount((_days, options) => new Promise<UsageSummary>((resolve) => { answers[options ? 0 : 1] = resolve; }));
      await act(async () => { answers[0](codex(31)); });
      await act(async () => { answers[1](older()); });
      expect(row().textContent).toContain('69% remaining');
      expect(row().textContent).toContain('as of just now');
    });

    it('keeps a newer window when a late answer is newer only than the oldest window of the refreshed one', async () => {
      const both = (weekly: number, fiveHour: number, read: [weekly: number, fiveHour: number]) => codex(
        weekly, { asOf: iso(-read[0]), fiveHour: { usedPercent: fiveHour, resetsAt: iso(3_600_000) } },
        { windowReadAt: { weekly: iso(-read[0]), fiveHour: iso(-read[1]) } },
      );
      const answers: Array<(summary: UsageSummary) => void> = [];
      mount((_days, options) => new Promise<UsageSummary>((resolve) => { answers[options ? 0 : 1] = resolve; }));
      await act(async () => { answers[0](both(31, 20, [10 * MIN, 0])); });
      await act(async () => { answers[1](both(32, 10, [3.5 * MIN, 3.5 * MIN])); });
      expect(screen.getByRole('meter', { name: 'Codex 5-hour limit' })).toHaveAttribute('aria-valuenow', '80');
      expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '68');
      expect(row().textContent).toContain('as of 3m ago');
    });

    it('stops saying where a rate leads once its newest reading is over 30 minutes old, while the page stays open', async () => {
      vi.useFakeTimers({ now: Date.parse('2026-12-05T12:00:00.000Z') });
      try {
        const get = mount(async () => codex(40, {}, { projections: { weekly: [{ lookback: '2h', newestAt: Date.now() - 5 * MIN, outcome: 'left', leftPercent: 20 }] } }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const asked = get.mock.calls.length;
        expect(row().textContent).toContain('~20% left at reset');
        await act(async () => { await vi.advanceTimersByTimeAsync(24 * MIN); });
        expect(row().textContent).toContain('~20% left at reset');
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * MIN); });
        expect(row().textContent).not.toContain('left at reset');
        expect(row().textContent).toContain('60% remaining');
        // The page's own clock does it: nothing is read again.
        expect(get).toHaveBeenCalledTimes(asked);
      } finally {
        vi.useRealTimers();
      }
    });

    it('names a model group once over its windows', async () => {
      mount(async () => ({ ...base, providers: [{ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: { state: 'known', source: 'cli_query', asOf: iso(0), buckets: [
        { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 4, resetsAt: iso(86_400_000) },
        { group: 'Gemini Models', bucket: 'Five Hour Limit Remaining', window: '5h', usedPercent: 2, resetsAt: iso(3_600_000) },
      ] } }] }));
      await screen.findByText('96% remaining');
      expect(screen.getAllByText('Gemini Models')).toHaveLength(1);
      expect(screen.getByTestId('usage-quota-antigravity-cli').textContent).not.toContain('Weekly Limit Remaining');
      expect(screen.getByTestId('usage-quota-antigravity-cli').textContent).not.toContain('Five Hour Limit Remaining');
      expect(screen.getByRole('meter', { name: 'Antigravity CLI Gemini Models 5-hour limit' })).toHaveAttribute('aria-valuenow', '98');
      expect(screen.queryByRole('button', { name: /other model group/i })).toBeNull();
    });

    it('shows only the limiting model group by default and reveals other groups on click', async () => {
      mount(async () => ({ ...base, providers: [{ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: { state: 'known', source: 'cli_query', asOf: iso(0), buckets: [
        { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 4, resetsAt: iso(86_400_000) },
        { group: 'Claude Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 70, resetsAt: iso(86_400_000) },
        { group: 'Claude Models', bucket: 'Five Hour Limit Remaining', window: '5h', usedPercent: 20, resetsAt: iso(3_600_000) },
        { group: 'Flash Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 15, resetsAt: iso(86_400_000) },
      ] } }] }));
      await screen.findByText('30% remaining');
      const agy = screen.getByTestId('usage-quota-antigravity-cli');
      expect(agy.textContent).toContain('Claude Models');
      expect(agy.textContent).not.toContain('Gemini Models');
      expect(agy.textContent).not.toContain('Flash Models');

      const toggle = screen.getByRole('button', { name: 'Show 2 other model groups' });
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveTextContent('Hide 2 other model groups');
      expect(agy.textContent).toContain('Gemini Models');
      expect(agy.textContent).toContain('96% remaining');
      expect(agy.textContent).toContain('Flash Models');
      expect(agy.textContent).toContain('85% remaining');
    });
  });
});
