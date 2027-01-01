import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { QuotaView } from '../../../shared/helper-routing';
import type { UsageSummary, UsageSummaryProvider } from '../../../shared/usage-summary';
import { USAGE_QUOTA_CACHE_KEY } from './usage-quota-cache';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { UsagePlanLimits } from './UsagePlanLimits';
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
  useOrchestratorStore.setState({ enabled: ['claude-code', 'codex-cli', 'antigravity-cli', 'copilot-cli'] });
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { clubhouse?: unknown }).clubhouse;
  localStorage.clear();
});

describe('UsageSettingsView', () => {
  it('lists each provider’s limit and tokens, with unknown shown as unknown', async () => {
    mount(async () => base);
    await screen.findByText('40% used');
    expect(screen.getByTestId('usage-quota-codex-cli').textContent).toContain('Weekly40% used');
    expect(screen.getByTestId('usage-quota-copilot-cli').textContent).toContain('unknown');
    expect(screen.getByTestId('usage-quota-copilot-cli').textContent).not.toMatch(/%/);
    expect(screen.getByTestId('usage-tokens-codex-cli').textContent).toContain('3 turns, 100 input (90 cached), 5 output, unknown reasoning');
    expect(screen.getByTestId('usage-tokens-copilot-cli').textContent).toContain('No usage logged');
    expect(screen.getByTestId('usage-role-helper').textContent).toContain('Helpers');
  });

  it('asks again for the last 7 days', async () => {
    const get = mount(async (days) => ({ ...base, days: days as 1 | 7 }));
    await screen.findByText('40% used');
    fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
    await waitFor(() => expect(get).toHaveBeenLastCalledWith(7));
    // Opening asks each CLI again once; changing the period doesn't.
    expect(get.mock.calls.filter((call) => call[1])).toEqual([[1, { refreshQuota: true }]]);
  });

  it('says no usage was recorded, and why, instead of showing zeros', async () => {
    mount(async () => ({ ...base, noLines: true, linesRecorded: false, roles: [], providers: base.providers.map(({ usage: _u, ...p }) => p) }));
    expect((await screen.findByTestId('usage-no-lines')).textContent).toContain('Usage is recorded while Logging is on');
    for (const id of ['codex-cli', 'copilot-cli']) {
      expect(screen.getByTestId(`usage-tokens-${id}`)).toHaveTextContent('No usage logged. Usage recording is off, so new turns aren’t counted');
    }
    expect(screen.queryByTestId('usage-role-helper')).toBeNull();
  });

  it('keeps a row for every enabled provider when nothing is logged yet with logging on', async () => {
    mount(async () => ({ ...base, noLines: true, roles: [], providers: base.providers.map(({ usage: _u, ...p }) => p) }));
    expect((await screen.findByTestId('usage-no-lines')).textContent).toBe('No usage recorded for this period yet.');
    for (const id of ['codex-cli', 'copilot-cli']) expect(screen.getByTestId(`usage-tokens-${id}`)).toHaveTextContent(/No usage logged$/);
    fireEvent.click(screen.getByRole('tab', { name: 'GitHub Copilot' }));
    expect(screen.getByTestId('usage-tokens-copilot-cli')).toHaveTextContent(/No usage logged$/);
    expect(screen.queryByTestId('usage-tokens-codex-cli')).toBeNull();
  });

  it('says why a provider has no totals, and which totals are partial', async () => {
    const [codex, copilot] = base.providers;
    const none = { turns: 2, turnsWithoutUsage: 2, turnsWithoutId: 0, uncachedInput: null, sources: {}, input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null,
      missing: { input: 2, cachedInput: 2, cacheWrite: 2, output: 2, reasoning: 2 } };
    mount(async () => ({ ...base, linesRecorded: false, providers: [
      { ...codex, usage: { ...codex.usage!, cacheWrite: 30, missing: { output: 1, reasoning: 3 } } },
      { ...copilot, usage: none },
      { id: 'claude-code', name: 'Claude Code', quotaKind: 'reader' },
    ] }));
    expect(await screen.findByTestId('usage-tokens-codex-cli')).toHaveTextContent('3 turns, 100 input (90 cached, 30 written to cache), 5 output, unknown reasoning. Totals are partial: 1 turn didn’t report output');
    expect(screen.getByTestId('usage-tokens-copilot-cli')).toHaveTextContent('2 turns, token usage not reported');
    expect(screen.getByTestId('usage-tokens-claude-code')).toHaveTextContent('No usage logged. Usage recording is off');
    expect(screen.queryByTestId('usage-no-lines')).toBeNull();
  });

  describe('Refresh', () => {
    type Read = { days: number; forced: boolean; answer: (summary: UsageSummary) => void; fail: (err: Error) => void };
    const used = (days: 1 | 7, input: number, percent = 40): UsageSummary => ({
      ...base, days, since: `since-${input}`,
      providers: [{ ...base.providers[0], quota: { state: 'known', source: 'cli_query', asOf: new Date().toISOString(), weekly: { usedPercent: percent, resetsAt: null } }, usage: { ...base.providers[0].usage!, input } }, base.providers[1]],
      roles: [{ ...base.roles[0], input }],
    });
    /** Mounts with every read held open, in the order the page asked. */
    function held(): Read[] {
      const reads: Read[] = [];
      mount((days, options) => new Promise<UsageSummary>((answer, fail) => { reads.push({ days, forced: !!options, answer, fail }); }));
      return reads;
    }
    const settle = (read: Read, summary: UsageSummary) => act(async () => { read.answer(summary); });
    const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const pick = (days: 1 | 7) => fireEvent.change(screen.getByTestId('usage-period'), { target: { value: String(days) } });
    const tokens = () => screen.getByTestId('usage-tokens-codex-cli').textContent;
    async function opened(): Promise<Read[]> {
      const reads = held();
      expect(reads.map((r) => [r.days, r.forced])).toEqual([[1, true], [1, false]]);
      await settle(reads[0], used(1, 100));
      await settle(reads[1], used(1, 100));
      return reads;
    }

    it('reads the limits, tokens, roles and dates again for the selected period, in one request', async () => {
      const reads = await opened();
      pick(7);
      await settle(reads[2], used(7, 700));
      refresh();
      expect(reads.slice(3).map((r) => [r.days, r.forced])).toEqual([[7, true]]);
      await settle(reads[3], used(7, 750, 55));
      expect(tokens()).toContain('750 input');
      expect(screen.getByTestId('usage-role-helper')).toHaveTextContent('750 input');
      expect(screen.getByText('Since since-750 (UTC)')).toBeVisible();
      expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('55% used');
    });

    it('keeps the newly selected period when a refresh of the earlier one answers late', async () => {
      const reads = await opened();
      refresh();
      pick(7);
      await settle(reads[3], used(7, 700));
      await settle(reads[2], used(1, 150, 60));
      expect(tokens()).toContain('700 input');
      // The limits don't depend on the period.
      expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('60% used');
    });

    it('keeps a later read of the same period when an earlier refresh answers or fails after it', async () => {
      const reads = await opened();
      refresh();
      pick(7);
      pick(1);
      await settle(reads[4], used(1, 180));
      await act(async () => { reads[2].fail(new Error('gone')); });
      expect(tokens()).toContain('180 input');
      expect(screen.queryByText(/Couldn’t read usage/)).toBeNull();
    });

    it('keeps the totals and says so when it fails, then clears that on the next answer', async () => {
      const reads = await opened();
      refresh();
      await act(async () => { reads[2].fail(new Error('gone')); });
      expect(screen.getByText('Couldn’t read usage. gone')).toBeVisible();
      expect(tokens()).toContain('100 input');
      refresh();
      await settle(reads[3], used(1, 120));
      expect(screen.queryByText(/Couldn’t read usage/)).toBeNull();
      expect(tokens()).toContain('120 input');
    });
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
      expect(meter).toHaveAttribute('aria-valuenow', '40');
      expect(meter).toHaveAttribute('aria-valuetext', '40% used');
      expect(screen.getByTestId('usage-bar-fill')).toHaveStyle({ width: '40%' });
      expect(parseFloat(screen.getByTestId('usage-bar-pace').style.left)).toBeCloseTo((5 / 7) * 100, 0);
      expect(row().textContent).toContain('Even pace: 71% used by now');
      expect(row().textContent).toMatch(/Resets \w{3}/);
      expect(row().textContent).toContain('At the last 24 hours’ rate, projected ~80% used at reset');
      expect(row().textContent).not.toContain('5-hour');
    });

    it('has no pace marker for a window of unknown length', async () => {
      mount(async () => codex(0, { weekly: null, otherWindows: [{ usedPercent: 12, resetsAt: iso(86_400_000) }] }));
      await screen.findByText('12% used');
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
      expect(row().textContent).toContain('25% used');
      expect(row().textContent).toContain('as of 2m ago');
      expect(screen.getByRole('status').textContent).toBe('Refreshing…');
      await act(async () => { answer(codex(31)); });
      expect(row().textContent).toContain('31% used');
      expect(row().textContent).toContain('as of just now');
      expect(screen.queryByRole('status')).toBeNull();
      expect(localStorage.getItem(USAGE_QUOTA_CACHE_KEY)).toContain('"usedPercent":31');
    });

    it('keeps the last readings, and says so, when they can’t be refreshed', async () => {
      seed(25, 3 * 60 * MIN);
      mount(async () => failed());
      await waitFor(() => expect(row().textContent).toContain('couldn’t refresh'));
      expect(row().textContent).toContain('25% used');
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
      await waitFor(() => expect(row().textContent).toContain('20% used'));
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
      expect(row().textContent).toContain('25% used');
      expect(row().textContent).toContain('as of 3h ago');
      expect(row().textContent).toContain('couldn’t refresh');
    });

    it('keeps the last readings when the read itself throws', async () => {
      seed(25, 3 * 60 * MIN);
      mount(async () => { throw new Error('gone'); });
      await waitFor(() => expect(row().textContent).toContain('couldn’t refresh'));
      expect(row().textContent).toContain('25% used');
    });

    it('forgets the last readings for a login that has no plan limits', async () => {
      seed(25, 3 * 60 * MIN);
      mount(async () => codex(0, { state: 'unknown', unknownReason: 'not_applicable', weekly: undefined }));
      await waitFor(() => expect(row().textContent).toBe('Codexunknown'));
      await waitFor(() => expect(localStorage.getItem(USAGE_QUOTA_CACHE_KEY)).toBe('{}'));
    });

    it('saves window numbers and times only', async () => {
      mount(async () => codex(31, { source: 'session_event' }, { projections: { weekly: [{ lookback: '2h', newestAt: Date.now(), outcome: 'left', leftPercent: 60 }] } }));
      await screen.findByText('31% used');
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
      expect(row().textContent).toContain('31% used');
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
      expect(screen.getByRole('meter', { name: 'Codex 5-hour limit' })).toHaveAttribute('aria-valuenow', '20');
      expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '32');
      expect(row().textContent).toContain('as of 3m ago');
    });

    it('stops saying where a rate leads once its newest reading is over 30 minutes old, while the page stays open', async () => {
      vi.useFakeTimers({ now: Date.parse('2026-12-05T12:00:00.000Z') });
      try {
        const get = mount(async () => codex(40, {}, { projections: { weekly: [{ lookback: '2h', newestAt: Date.now() - 5 * MIN, outcome: 'left', leftPercent: 20 }] } }));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const asked = get.mock.calls.length;
        expect(row().textContent).toContain('projected ~80% used at reset');
        await act(async () => { await vi.advanceTimersByTimeAsync(24 * MIN); });
        expect(row().textContent).toContain('projected ~80% used at reset');
        await act(async () => { await vi.advanceTimersByTimeAsync(2 * MIN); });
        expect(row().textContent).not.toContain('left at reset');
        expect(row().textContent).toContain('40% used');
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
      await screen.findByText('4% used');
      expect(screen.getAllByText('Gemini Models')).toHaveLength(1);
      expect(screen.getByTestId('usage-quota-antigravity-cli').textContent).not.toContain('Weekly Limit Remaining');
      expect(screen.getByTestId('usage-quota-antigravity-cli').textContent).not.toContain('Five Hour Limit Remaining');
      expect(screen.getByRole('meter', { name: 'Antigravity CLI Gemini Models 5-hour limit' })).toHaveAttribute('aria-valuenow', '2');
      expect(screen.queryByRole('button', { name: /other model group/i })).toBeNull();
    });

    // A positive remaining_fraction of 0.004 rounds to 100% used without a reached flag.
    it.each([0, 100])('shows both groups without marking Antigravity full when Gemini reads %i%% used', async (usedPercent) => {
      mount(async () => ({ ...base, providers: [{ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: { state: usedPercent === 100 ? 'near_limit' : 'known', source: 'cli_query', asOf: iso(0), buckets: [
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: iso(86_400_000) },
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent, resetsAt: iso(86_400_000) },
        { group: 'Gemini Models', bucket: '5-hour', window: '5h', usedPercent: 0, resetsAt: iso(3_600_000) },
      ] } }] }));
      const agy = screen.getByTestId('usage-quota-antigravity-cli');
      const plan = within(agy);
      const weekly = await plan.findByRole('meter', { name: 'Antigravity CLI Gemini Models weekly limit' });
      expect(weekly).toBeVisible();
      expect(weekly).toHaveAttribute('aria-valuetext', `${usedPercent}% used`);
      expect(plan.getByText('Gemini Models')).toBeVisible();
      expect(plan.getAllByText('0% used')).toHaveLength(usedPercent === 0 ? 2 : 1);
      expect(plan.getByRole('meter', { name: 'Antigravity CLI Gemini Models 5-hour limit' })).toHaveAttribute('aria-valuetext', '0% used');
      expect(plan.getByText('Antigravity CLI')).not.toHaveTextContent(/full|exhausted|limit reached/i);
      expect(agy).not.toHaveTextContent(/\b(full|exhausted)\b/i);
      expect(plan.getByText('Claude and GPT models')).not.toBeVisible();
      fireEvent.click(plan.getByText('Other model pools'));
      expect(plan.getByText('Claude and GPT models')).toBeVisible();
      expect(agy.textContent).toMatch(/Gemini ModelsWeekly.*Claude and GPT modelsWeekly100% used \(Limit reached\).*Resets /);
      expect(plan.queryByRole('button')).toBeNull();
    });

    it('keeps secondary windows inspectable beneath Gemini when three groups have quota', async () => {
      mount(async () => ({ ...base, providers: [{ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: { state: 'known', source: 'cli_query', asOf: iso(0), buckets: [
        { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 4, resetsAt: iso(86_400_000) },
        { group: 'Claude Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 70, resetsAt: iso(86_400_000) },
        { group: 'Claude Models', bucket: 'Five Hour Limit Remaining', window: '5h', usedPercent: 20, resetsAt: iso(3_600_000) },
        { group: 'Flash Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 15, resetsAt: iso(86_400_000) },
      ] } }] }));
      await screen.findByText('70% used');
      const agy = screen.getByTestId('usage-quota-antigravity-cli');
      expect(agy.textContent).toContain('Claude Models');
      expect(within(agy).queryByRole('button')).toBeNull();
      for (const disclosure of within(agy).getAllByText('Other model pools')) {
        const details = disclosure.closest('details');
        expect(details).not.toHaveAttribute('open');
        fireEvent.click(disclosure);
        expect(details).toHaveAttribute('open');
      }
      expect(within(agy).getAllByRole('meter')).toHaveLength(4);
      expect(agy.textContent).toContain('20% used');
      expect(agy.textContent).toContain('Gemini Models');
      expect(agy.textContent).toContain('4% used');
      expect(agy.textContent).toContain('Flash Models');
      expect(agy.textContent).toContain('15% used');
    });
  });
});

it('switches enabled provider tabs with arrow, Home and End keys', async () => {
  useOrchestratorStore.setState({ enabled: ['codex-cli'] });
  mount(async () => base);
  const summary = screen.getByRole('tab', { name: 'Summary' });
  const codex = screen.getByRole('tab', { name: 'Codex' });
  expect(screen.queryByRole('tab', { name: 'GitHub Copilot' })).toBeNull();
  fireEvent.keyDown(summary, { key: 'ArrowRight' });
  expect(codex).toHaveFocus();
  expect(codex).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', codex.id);
  expect(screen.getByText(/No role breakdown for this provider/)).toBeVisible();
  fireEvent.keyDown(codex, { key: 'Home' });
  expect(summary).toHaveFocus();
  fireEvent.keyDown(summary, { key: 'End' });
  expect(codex).toHaveFocus();
  fireEvent.keyDown(codex, { key: 'ArrowRight' });
  expect(summary).toHaveFocus();
  await screen.findByText('40% used');
});

it('preserves remote plan limits and sanitizes private bucket labels', () => {
  render(<UsagePlanLimits remote refreshing={false} missed={new Set()} quotas={{ 'antigravity-cli': {
    asOf: null, latest: null, bars: [
      { key: 'private', group: 'private account', label: 'private bucket', limitName: 'private limit', usedPercent: 90, windowMs: null, resetsAt: null, asOf: null },
      { key: 'gemini', group: 'Gemini Models', label: 'Weekly', limitName: 'weekly limit', usedPercent: 20, windowMs: null, resetsAt: null, asOf: null },
    ],
  } }} />);
  expect(screen.getByText('20% used')).toBeVisible();
  expect(screen.getByText('Other model pools').closest('details')).not.toHaveAttribute('open');
  expect(screen.queryByText(/private account|private bucket|private limit/)).toBeNull();
});

it('renders 15-day burn history chart and provider-scoped role breakdown on provider tabs', async () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const day = 86_400_000;
  const rich: UsageSummary = {
    ...base,
    providers: [
      {
        ...base.providers[0],
        quotaHistory: [{
          windowKey: 'weekly',
          label: 'Weekly',
          samples: [
            { at: now - 2 * day, usedPercent: 12, resetsAt: now + 5 * day },
            { at: now, usedPercent: 40, resetsAt: now + 5 * day },
          ],
        }],
        roles: [
          { role: 'helper', turns: 2, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 10, missing: {}, sources: {}, input: 80, cachedInput: 70, cacheWrite: null, output: 4, reasoning: null },
        ],
      },
      {
        ...base.providers[1],
        roles: [],
      },
    ],
    roles: [
      { role: 'helper', turns: 2, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 10, missing: {}, sources: {}, input: 80, cachedInput: 70, cacheWrite: null, output: 4, reasoning: null },
      { role: 'dispatcher', turns: 5, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 20, missing: {}, sources: {}, input: 500, cachedInput: 0, cacheWrite: null, output: 20, reasoning: null },
    ],
  };

  useOrchestratorStore.setState({ enabled: ['codex-cli', 'copilot-cli'] });
  (window as unknown as { clubhouse: unknown }).clubhouse = {
    app: {
      getUsageSummary: vi.fn(async () => rich),
      getHelperRouting: vi.fn(async () => ({ autoBudget: { policy: { version: 1, enabled: true, reserves: { 'codex-cli': 25 } } } })),
    },
  };
  render(<UsageSettingsView />);
  await screen.findByText('40% used');

  fireEvent.click(screen.getByRole('tab', { name: /Codex/i }));
  expect(screen.getByTestId('usage-burn-chart')).toBeVisible();
  expect(screen.getByTestId('usage-burn-reserve-line')).toBeInTheDocument();
  expect(screen.getByTestId('usage-role-helper')).toHaveTextContent('2 turns, 80 input (70 cached), 4 output');
  expect(screen.queryByTestId('usage-role-dispatcher')).toBeNull();
  expect(screen.queryByText(/No role breakdown for this provider/)).toBeNull();

  fireEvent.click(screen.getByRole('tab', { name: /GitHub Copilot/i }));
  expect(screen.getByTestId('usage-burn-chart-unavailable')).toBeVisible();
  expect(screen.getByTestId('usage-provider-roles-empty')).toHaveTextContent('No role-attributed turns logged for GitHub Copilot');
  expect(screen.getByText(/Terminal runs and plan limits are not reported/)).toBeVisible();
});

it('draws the provider tabs as a compact tab strip', async () => {
  mount(async () => base);
  const list = screen.getByRole('tablist', { name: 'Usage providers' });
  const [summary, ...others] = within(list).getAllByRole('tab');
  expect(summary).toHaveClass('text-xs', 'focus-ring', 'border-ctp-text');
  expect(summary).toHaveAttribute('tabindex', '0');
  for (const tab of others) {
    expect(tab).toHaveClass('text-xs', 'border-transparent');
    expect(tab).toHaveAttribute('tabindex', '-1');
  }
  fireEvent.keyDown(summary, { key: 'ArrowLeft' });
  expect(others[others.length - 1]).toHaveFocus();
  expect(others[others.length - 1]).toHaveAttribute('aria-selected', 'true');
  await screen.findByTestId('usage-tokens-copilot-cli');
});

describe('Summary dashboard', () => {
  const at = Date.parse('2026-12-10T12:00:00.000Z');
  const withHistory: UsageSummary = {
    ...base,
    providers: [
      { ...base.providers[0], quotaHistory: [{ windowKey: 'weekly', label: 'Weekly', samples: [
        { at: at - 86_400_000, usedPercent: 12, resetsAt: at + 86_400_000 },
        { at, usedPercent: 40, resetsAt: at + 86_400_000 },
      ] }] },
      base.providers[1],
      { id: 'claude-code', name: 'Claude Code', quotaKind: 'reader' },
    ],
  };

  it('shows a quota card per provider with its limiting window, and opens its tab', async () => {
    mount(async () => withHistory);
    const card = await screen.findByTestId('usage-card-codex-cli');
    await within(card).findByText('40% used');
    expect(within(card).getByText('40%')).toBeVisible();
    expect(card).toHaveTextContent('weekly limit');
    expect(within(screen.getByTestId('usage-card-copilot-cli')).queryByRole('meter')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open Codex tab' }));
    const tab = screen.getByRole('tab', { name: 'Codex' });
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(tab).toHaveFocus();
    expect(screen.queryByTestId('usage-card-codex-cli')).toBeNull();
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('40% used');
  });

  it('opens a provider’s tab from anywhere on its card', async () => {
    mount(async () => withHistory);
    fireEvent.click(await screen.findByTestId('usage-quota-copilot-cli'));
    expect(screen.getByRole('tab', { name: 'GitHub Copilot' })).toHaveAttribute('aria-selected', 'true');
  });

  it('draws a 15-day sparkline for each provider with history, and says why for the rest', async () => {
    mount(async () => withHistory);
    expect(await screen.findByRole('img', { name: 'Codex Weekly 15-day burn history: latest 40% used, peak 40% used.' })).toBeInTheDocument();
    expect(screen.getByTestId('usage-spark-claude-code')).toHaveTextContent('Not enough history yet');
    expect(screen.getByTestId('usage-spark-copilot-cli')).toHaveTextContent('Doesn’t report plan limits');
  });

  it('draws token mix and provider share bars, leaving unknown figures out', async () => {
    mount(async () => withHistory);
    const bar = await screen.findByTestId('usage-token-bar-codex-cli');
    expect(bar).toHaveAccessibleName('Codex token mix: uncached input 10, cached input 90, output 5; unknown: cache writes');
    expect([...bar.querySelectorAll('[data-kind]')].map((el) => el.getAttribute('data-kind'))).toEqual(['input', 'cachedInput', 'output']);
    expect(screen.getByTestId('usage-role-bar-helper')).toBeInTheDocument();
    expect(screen.getByTestId('usage-provider-share')).toHaveTextContent('Codex 100%');
    expect(screen.queryByTestId('usage-token-bar-copilot-cli')).toBeNull();
  });
});

describe('partial history', () => {
  const summary = (over: Partial<UsageSummary>): UsageSummary => ({ ...base, since: '2026-12-16', ...over });
  const lead = 'Some turns since 2026-12-16 (UTC) may be missing, so these totals are a lower bound.';
  const gap = ' Usage history has no known gap from 2026-12-22 (UTC). Turns recorded before then are still counted.';

  it.each<[string, Partial<UsageSummary>, string]>([
    ['history has a hole after the period starts', { partialHistory: true, coverageStart: '2026-12-22' }, lead + gap],
    ['coverage starts on the first day', { partialHistory: true, coverageStart: '2026-12-16' }, lead],
    ['coverage starts before the period', { partialHistory: true, coverageStart: '2026-12-01' }, lead],
    ['no coverage day can be named', { partialHistory: true }, lead],
    ['recording is off', { partialHistory: true, coverageStart: '2026-12-22', linesRecorded: false }, lead],
  ])('says so when %s, on every tab', async (_name, over, note) => {
    mount(async () => summary(over));
    expect(await screen.findByText('Since 2026-12-16 (UTC) · partial')).toBeVisible();
    expect(screen.getByTestId('usage-partial-history').textContent).toBe(note);
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
    expect(screen.getByTestId('usage-partial-history')).toBeVisible();
  });

  it.each<[string, Partial<UsageSummary>]>([
    ['history covers the period', { partialHistory: false, coverageStart: '2026-12-01' }],
    ['an older host doesn’t say', {}],
  ])('raises no notice when %s', async (_name, over) => {
    mount(async () => summary(over));
    expect(await screen.findByText('Since 2026-12-16 (UTC)')).toBeVisible();
    expect(screen.queryByTestId('usage-partial-history')).toBeNull();
  });
});

describe('provider share', () => {
  const [codex] = base.providers;
  const figures = (input: number | null, output: number | null) => ({ ...codex.usage!, input, output, cachedInput: null, cacheWrite: null });
  const share = async (over: Partial<UsageSummary>) => {
    mount(async () => ({ ...base, ...over }));
    return screen.findByTestId('usage-provider-share');
  };

  it('keeps a reported 0 apart from unknown, and counts providers with no descriptor', async () => {
    const bar = await share({
      providers: [
        { ...codex, usage: figures(30, 0) },
        { id: 'claude-code', name: 'Claude Code', quotaKind: 'reader', usage: figures(0, 0) },
        { id: 'copilot-cli', name: 'GitHub Copilot', quotaKind: 'unknown', usage: figures(null, null) },
      ],
      otherProviders: [{ ...figures(10, 0), provider: 'mystery-cli' }],
    });
    expect([...bar.querySelectorAll('li')].map((li) => li.textContent)).toEqual(
      ['Codex 75%', 'Claude Code 0%', 'GitHub Copilot unknown', 'mystery-cli 25%']);
  });

  it('marks a share partial when a turn that reported usage left input or output out', async () => {
    const bar = await share({ providers: [
      { ...codex, usage: { ...figures(30, 10), missing: { input: 1, output: 1 } } },
      // A turn that reported nothing at all doesn't make the share partial.
      { id: 'claude-code', name: 'Claude Code', quotaKind: 'reader', usage: { ...figures(30, 10), turnsWithoutUsage: 1, missing: { input: 1, output: 1 } } },
    ] });
    expect(bar).toHaveTextContent('Share of reported input and output tokens');
    expect([...bar.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Codex 50% (partial)', 'Claude Code 50%']);
  });

  it('keeps shares finite however many huge rows there are', async () => {
    // Large enough that the 600 weights add up past Number.MAX_VALUE.
    const huge = figures(1.7e308, 1.7e308);
    const bar = await share({ providers: [], otherProviders: Array.from({ length: 600 }, (_, i) => ({ ...huge, provider: `cli-${i}` })) });
    const widths = [...bar.querySelectorAll<HTMLElement>('[style]')].map((el) => parseFloat(el.style.width));
    expect(widths).toHaveLength(600);
    for (const width of widths) expect(width).toBeCloseTo(100 / 600);
  });

  it('shows 0% when every reported figure is 0', async () => {
    expect(await share({ providers: [{ ...codex, usage: figures(0, 0) }] })).toHaveTextContent('Codex 0%');
  });

  it('keeps bar widths finite when totals are too large to add', async () => {
    const huge = figures(1e308, 1e308);
    const bar = await share({ providers: [{ ...codex, usage: huge }, { id: 'claude-code', name: 'Claude Code', quotaKind: 'reader', usage: huge }] });
    expect(bar).toHaveTextContent('Codex 50%');
    const widths = [...document.querySelectorAll<HTMLElement>('[data-testid="usage-provider-share"] [style], [data-testid="usage-token-bar-codex-cli"] [style]')].map((el) => el.style.width);
    expect(widths).toEqual(['50%', '50%', '100%', '50%', '50%']);
  });
});

it('puts plan limits above the usage stats and the ledger, and dates a local period without UTC', async () => {
  mount(async () => ({ ...base, since: '2026-12-31', sinceAt: '2026-12-31T06:00:00.000Z', partialHistory: true }));
  (window as unknown as { clubhouse: { app: Record<string, unknown> } }).clubhouse.app.usageLedger = vi.fn(async () => ({}));
  await screen.findByText('40% used');
  const follows = (a: HTMLElement, b: HTMLElement) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const limits = screen.getByRole('heading', { name: 'Plan limits' });
  const stats = screen.getByRole('heading', { name: 'Usage stats' });
  const ledger = screen.getByRole('heading', { name: 'Usage ledger' });
  expect(follows(screen.getByRole('tablist', { name: 'Usage providers' }), limits)).toBe(true);
  expect(follows(limits, screen.getByRole('heading', { name: 'Burn history' }))).toBe(true);
  expect(follows(screen.getByRole('heading', { name: 'Burn history' }), stats)).toBe(true);
  expect(follows(stats, screen.getByRole('heading', { name: 'Tokens used' }))).toBe(true);
  expect(follows(screen.getByRole('heading', { name: 'By role' }), ledger)).toBe(true);
  expect(screen.getByText('Since Dec 31, 2026 · partial')).toBeVisible();
  expect(screen.getByTestId('usage-partial-history').textContent).toBe('Some turns since Dec 31, 2026 may be missing, so these totals are a lower bound.');
});

it('names the meter each forecast is about, so a model pool is not read as the weekly one', () => {
  const projections = [{ lookback: '2h' as const, newestAt: Date.now(), outcome: 'left' as const, leftPercent: 20 }];
  const bar = (key: string, label: string, limitName: string, usedPercent: number, group?: string) => ({
    key, label, limitName, usedPercent, ...(group && { group }), windowMs: null, resetsAt: null, asOf: null, projections,
  });
  render(<UsagePlanLimits refreshing={false} missed={new Set()} providerIds={['claude-code']} quotas={{ 'claude-code': { asOf: null, latest: null, bars: [
    bar('weekly', 'Weekly', 'weekly limit', 77),
    bar('fiveHour', '5-hour', '5-hour limit', 10),
    bar('model:opus', 'Weekly, Opus', 'Opus weekly limit', 0),
    bar('model:sonnet', 'Weekly, Sonnet', 'Sonnet weekly limit', 0),
    bar('model:Fable', 'Weekly, Fable', 'Fable weekly limit', 0),
    bar('bucket:x', 'Weekly', 'weekly limit', 5, 'Flash Models'),
  ] } }} />);
  const names = Array.from(screen.getByTestId('usage-quota-claude-code').querySelectorAll('summary'), (el) => el.textContent)
    .filter((text) => text?.endsWith('forecast'));
  expect(names).toEqual(['Weekly forecast', '5-hour forecast', 'Opus forecast', 'Sonnet forecast', 'Fable forecast', 'Flash Models · Weekly forecast']);
});
