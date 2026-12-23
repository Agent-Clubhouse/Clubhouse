import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HELPER_ROUTING_LABELS, type HelperRoutingSettings, type HelperRoutingUpdateResult, type PresetCellView, type QuotaView } from '../../../shared/helper-routing';
import { HelperPresetsSection } from './HelperPresetsSection';
import { orderedProviders } from './helper-auto-pick';
import { defaultAutoBudgetPolicy } from '../../../shared/helper-auto-budget';

const cell = (fields: Partial<PresetCellView> = {}): PresetCellView => ({
  effective: { model: 'opus', effort: 'high' }, source: 'builtin', state: 'valid', custom: null, builtin: { model: 'opus', effort: 'high' }, editable: true, ...fields,
});

const copilotCell = (fields: Partial<PresetCellView> = {}): PresetCellView => cell({
  effective: { model: 'claude-sonnet-5.5', effort: 'medium' }, builtin: { model: 'claude-sonnet-5.5', effort: 'medium' }, ...fields,
});

const SERVER_TIME = '2027-01-15T08:10:00.000Z';
let providerQuota: QuotaView;

function settings(
  hard: Partial<PresetCellView> = {},
  revision = 'r1.0',
  bounds: { minimum?: Partial<PresetCellView>; maximum?: Partial<PresetCellView> } = {},
): HelperRoutingSettings {
  return {
    revision,
    serverTime: SERVER_TIME,
    auto: { effective: false, source: 'default', reason: 'not_enabled', scopes: { app: { value: false, editable: true } } },
    labels: HELPER_ROUTING_LABELS,
    providers: {
      'claude-code': {
        autoEligible: true,
        autoCandidate: true,
        quota: providerQuota,
        choices: { source: 'live', asOf: null, models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high'] }, { id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }] },
        cells: {
          minimum: cell({ follows: 'easy', ...bounds.minimum }),
          easy: cell(),
          medium: cell(),
          hard: cell(hard),
          maximum: cell({ follows: 'hard', ...bounds.maximum }),
        },
      },
      // Copilot has unreadable quota and a model list that may report no levels.
      'copilot-cli': {
        autoEligible: true,
        autoCandidate: true,
        quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null },
        choices: { source: 'live', asOf: null, models: [{ id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'] }, { id: 'claude-haiku-4.5', label: 'Claude Haiku 4.5', efforts: [] }] },
        cells: {
          minimum: copilotCell({ follows: 'easy' }),
          easy: copilotCell(),
          medium: copilotCell(),
          hard: copilotCell(),
          maximum: copilotCell({ follows: 'hard' }),
        },
      },
      // A provider with no mapping at all is still left off the page.
      'other-cli': { autoEligible: false, reason: 'auto_not_supported', quota: { state: 'unknown', unknownReason: 'not_supported', source: 'none', asOf: null }, cells: null },
    },
  };
}

const app = () => window.clubhouse.app as unknown as { getHelperRouting: ReturnType<typeof vi.fn>; updateHelperRouting: ReturnType<typeof vi.fn> };

beforeEach(() => {
  providerQuota = { state: 'known', source: 'cli_query', asOf: '2027-01-15T08:00:00.000Z', limitingWindow: 'weekly', resetsAt: null, weekly: { usedPercent: 41, resetsAt: null }, fiveHour: null, refreshAfterSeconds: 300 };
  window.clubhouse.app.getHelperRouting = vi.fn(async () => settings());
  window.clubhouse.app.updateHelperRouting = vi.fn(async () => ({ ok: true as const, settings: settings({ source: 'custom', custom: { model: 'sonnet', effort: null } }, 'r2.0') }));
});

describe('HelperPresetsSection (#2671)', () => {
  it('offers an explicit reset-aware opt-in with stored 10% reserves without enabling Auto or Copilot', async () => {
    const shown = { ...settings(), copilotAuto: false, autoBudget: { policy: null, invalid: false, editable: true } };
    app().getHelperRouting.mockResolvedValue(shown);
    render(<HelperPresetsSection />);
    await screen.findByTestId('helper-budget-enabled');
    expect(screen.getByText(/Prefers eligible weekly budget within 48 hours of reset/)).toBeTruthy();
    expect(screen.getByText(/respecting each CLI’s reserve/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('helper-budget-enabled'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', autoBudgetPolicy: defaultAutoBudgetPolicy() }));
  });

  it('edits one provider reserve while preserving the other provider and the separate Copilot allowance', async () => {
    const policy = { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 17, 'codex-cli': 23 } };
    app().getHelperRouting.mockResolvedValue({ ...settings(), copilotAuto: false, autoBudget: { policy, invalid: false, editable: true } });
    render(<HelperPresetsSection />);
    fireEvent.change(await screen.findByTestId('helper-budget-claude-code'), { target: { value: '20' } });
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', autoBudgetPolicy: {
      ...policy, reserves: { 'claude-code': 20, 'codex-cli': 23 },
    } }));
    expect(screen.queryByTestId('helper-budget-copilot-cli')).toBeNull();
  });

  it('turns the preference off with its selected values retained for a later opt-in', async () => {
    const policy = { ...defaultAutoBudgetPolicy(), reserves: { 'claude-code': 20, 'codex-cli': 25 } };
    app().getHelperRouting.mockResolvedValue({ ...settings(), autoBudget: { policy, invalid: false, editable: true } });
    render(<HelperPresetsSection />);
    fireEvent.click(await screen.findByTestId('helper-budget-enabled'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', autoBudgetPolicy: { ...policy, enabled: false } }));
  });

  it('shows a repair path for an unreadable policy and respects an app-scope editing restriction', async () => {
    app().getHelperRouting.mockResolvedValue({ ...settings(), autoBudget: { policy: null, invalid: true, editable: true } });
    render(<HelperPresetsSection />);
    await screen.findByText('Use legacy selection');
    expect(screen.getByRole('alert').textContent).toContain('Smart routing starts are paused');
    fireEvent.click(screen.getByText('Use legacy selection'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', autoBudgetPolicy: { ...defaultAutoBudgetPolicy(), enabled: false } }));
  });

  it('leaves reset-aware controls absent on an older desktop and disabled at a noneditable scope', async () => {
    const { unmount } = render(<HelperPresetsSection />);
    await screen.findByTestId('helper-presets-auto');
    expect(screen.queryByTestId('helper-budget-policy')).toBeNull();
    unmount();
    app().getHelperRouting.mockResolvedValue({ ...settings(), autoBudget: { policy: defaultAutoBudgetPolicy(), invalid: false, editable: false } });
    render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-budget-enabled')) as HTMLButtonElement).toHaveProperty('disabled', true);
    expect(screen.getByTestId('helper-budget-claude-code')).toHaveProperty('disabled', true);
  });

  it('turns Auto on app-wide with the revision it was made from', async () => {
    render(<HelperPresetsSection />);
    fireEvent.click(await screen.findByTestId('helper-presets-auto'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', auto: true }));
    expect(screen.getByText(/Lets an orchestrator ask Clubhouse to/)).toBeTruthy();
  });

  it('loads an existing saved schedule under Routing rules and saves it back unchanged (#4745)', async () => {
    const startMs = Date.parse('2027-01-15T08:00:00.123Z');
    const endMs = Date.parse('2027-01-15T09:30:00.456Z');
    const savedRule = {
      id: 'sched-legacy-1',
      provider: 'claude-code' as const,
      startMs,
      endMs,
      createdAtMs: Date.parse('2027-01-15T07:00:00.000Z'),
      zone: 'America/Los_Angeles',
    };
    const withSavedRule: HelperRoutingSettings = {
      ...settings(),
      autoRules: { rules: [savedRule], editable: true },
    };
    app().getHelperRouting.mockResolvedValue(withSavedRule);
    app().updateHelperRouting.mockResolvedValue({ ok: true as const, settings: withSavedRule });
    render(<HelperPresetsSection />);
    const rulesSection = await screen.findByTestId('helper-auto-rules');
    expect(rulesSection.textContent).toContain('Routing rules');
    expect(screen.getByTestId('helper-auto-rule-sched-legacy-1-kind').textContent).toBe('Time window');
    expect(screen.getByTestId('helper-auto-rule-sched-legacy-1').textContent).toContain('Active');
    fireEvent.click(screen.getByLabelText('Edit rule sched-legacy-1'));
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({
      revision: 'r1.0',
      autoRule: {
        operation: 'update',
        id: 'sched-legacy-1',
        provider: 'claude-code',
        startMs,
        endMs,
        zone: 'America/Los_Angeles',
      },
    }));
  });

  it('keeps the providers in a fixed order however main lists them, before and after a save (#3186)', async () => {
    const reorder = (shown: HelperRoutingSettings): HelperRoutingSettings => {
      const { 'claude-code': claude, ...rest } = shown.providers;
      // Main once added keys in the order its reads finished, so a save could put Claude last.
      return { ...shown, providers: { ...rest, 'codex-cli': { ...claude, autoCandidate: true }, 'claude-code': claude } };
    };
    window.clubhouse.app.getHelperRouting = vi.fn(async () => reorder(settings()));
    window.clubhouse.app.updateHelperRouting = vi.fn(async () => ({ ok: true as const, settings: reorder(settings({ source: 'custom', custom: { model: 'sonnet', effort: null } }, 'r2.0')) }));
    const order = () => [...document.querySelectorAll<HTMLElement>('[data-testid^="helper-presets-"][data-testid$="-cli"], [data-testid="helper-presets-claude-code"]')].map((el) => el.dataset.testid);
    render(<HelperPresetsSection />);
    await screen.findByTestId('helper-presets-claude-code');
    expect(order()).toEqual(['helper-presets-claude-code', 'helper-presets-codex-cli', 'helper-presets-copilot-cli']);
    fireEvent.change(screen.getByTestId('helper-preset-claude-code-hard-model'), { target: { value: 'sonnet' } });
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('sonnet'));
    expect(order()).toEqual(['helper-presets-claude-code', 'helper-presets-codex-cli', 'helper-presets-copilot-cli']);
  });

  it('marks an inactive provider and says its presets are saved for later (#3605)', async () => {
    const shown = settings();
    const { 'claude-code': claude, 'copilot-cli': copilot, ...rest } = shown.providers;
    window.clubhouse.app.getHelperRouting = vi.fn(async () => ({
      ...shown,
      providers: { ...rest, 'claude-code': { ...claude, enabled: false, available: true }, 'copilot-cli': { ...copilot, enabled: true, available: true } } as HelperRoutingSettings['providers'],
    }));
    render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-presets-claude-code-status')).textContent).toBe('Disabled, Available');
    expect(screen.getByTestId('helper-presets-copilot-cli-status').textContent).toBe('Enabled, Available');
    expect(screen.getByTestId('helper-presets-claude-code-inactive').textContent).toBe('Claude Code is turned off in Agents & CLIs, so Smart routing skips it while keeping its saved presets.');
    expect(screen.queryByTestId('helper-presets-copilot-cli-inactive')).toBeNull();
    // Presets stay editable.
    expect(screen.getByTestId('helper-preset-claude-code-hard-model')).toBeTruthy();
    expect(screen.getByText(/start a helper on Copilot, the only CLI turned on and available/)).toBeTruthy();
  });

  it('leaves Copilot out of the intro when its last-resort switch is off (#3605)', async () => {
    window.clubhouse.app.getHelperRouting = vi.fn(async () => ({ ...settings(), copilotAuto: false }));
    render(<HelperPresetsSection />);
    await screen.findByTestId('helper-presets-claude-code');
    expect(screen.getByText(/start a helper on Claude Code, the only CLI that is turned on and available/)).toBeTruthy();
    expect(screen.queryByText(/with Copilot as a last resort/)).toBeNull();
  });

  it('says nothing is eligible when the only provider on is Copilot with its switch off (#3605)', async () => {
    const shown = settings();
    window.clubhouse.app.getHelperRouting = vi.fn(async () => ({
      ...shown, copilotAuto: false,
      providers: { ...shown.providers, 'claude-code': { ...shown.providers['claude-code'], enabled: false } } as HelperRoutingSettings['providers'],
    }));
    render(<HelperPresetsSection />);
    expect(await screen.findByText(/Smart routing has nothing to pick right now/)).toBeTruthy();
  });

  it('shows no inactive note when the desktop does not report state', async () => {
    render(<HelperPresetsSection />);
    await screen.findByTestId('helper-presets-claude-code');
    expect(screen.queryByTestId('helper-presets-claude-code-status')).toBeNull();
    expect(screen.queryByTestId('helper-presets-claude-code-inactive')).toBeNull();
    expect(screen.getByText(/start a helper on Claude Code, the only CLI besides Copilot.*with Copilot as a last resort/)).toBeTruthy();
  });

  it('orders preset CLIs first, then any other by id', () => {
    expect(orderedProviders({ zed: 1, 'copilot-cli': 2, alpha: 3, 'claude-code': 4, 'codex-cli': 5 }).map(([id]) => id))
      .toEqual(['claude-code', 'codex-cli', 'copilot-cli', 'alpha', 'zed']);
  });

  it('lists Claude\'s presets and leaves out a provider with no mapping', async () => {
    render(<HelperPresetsSection />);
    expect(await screen.findByTestId('helper-presets-claude-code')).toBeTruthy();
    expect(screen.queryByTestId('helper-presets-other-cli')).toBeNull();
    expect(screen.queryByTestId('helper-presets-claude-code-not-candidate')).toBeNull();
    expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('opus');
    expect(screen.getByText(/starting model and effort/)).toBeTruthy();
  });

  it('shows the level a start really uses, even when the list gives the model none', async () => {
    const shown = settings();
    const claude = shown.providers['claude-code'];
    if (!claude.autoEligible) throw new Error('eligible');
    claude.choices.models = [{ id: 'opus', label: 'Opus', efforts: [] }];
    app().getHelperRouting.mockResolvedValue(shown);
    render(<HelperPresetsSection />);
    const select = await screen.findByTestId('helper-preset-claude-code-hard-effort') as HTMLSelectElement;
    expect(select.value).toBe('high');
    expect(select.disabled).toBe(false);
  });

  it('shows a stale saved level, not Default', async () => {
    app().getHelperRouting.mockResolvedValue(settings({
      state: 'stale', staleReason: 'effort_unavailable', custom: { model: 'opus', effort: 'ultra' }, fallback: 'builtin_preset',
    }));
    render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-preset-claude-code-hard-effort') as HTMLSelectElement).value).toBe('ultra');
  });

  it.each<[string, QuotaView, RegExp]>([
    ['known', { state: 'known', source: 'cli_query', asOf: '2027-01-15T08:00:00.000Z', limitingWindow: 'weekly', resetsAt: null, weekly: { usedPercent: 41, resetsAt: null } }, /^Limit available\. Weekly limit: 41% used\. Checked 10 min ago\./],
    ['low', { state: 'low', source: 'cli_query', asOf: SERVER_TIME, limitingWindow: 'fiveHour', resetsAt: null, fiveHour: { usedPercent: 85, resetsAt: null } }, /^Limit getting low\. 5-hour limit: 85% used\. Checked just now\./],
    ['near_limit', { state: 'near_limit', source: 'cli_query', asOf: SERVER_TIME, limitingWindow: 'weekly', resetsAt: null, weekly: { usedPercent: 96, resetsAt: null } }, /^Close to the limit\./],
    ['exhausted', { state: 'exhausted', source: 'session_event', asOf: SERVER_TIME, limitingWindow: 'weekly', resetsAt: null, weekly: { usedPercent: null, resetsAt: null } }, /^Limit reached\. Weekly limit\./],
    ['unknown, no plan', { state: 'unknown', unknownReason: 'not_applicable', source: 'cli_query', asOf: SERVER_TIME }, /^Plan limit unknown\. This login has no plan limit\./],
    ['unknown, stale', { state: 'unknown', unknownReason: 'stale', source: 'cli_query', asOf: '2027-01-15T07:00:00.000Z' }, /^Plan limit unknown\. Last checked too long ago\. Checked 70 min ago\./],
    ['unknown, failed', { state: 'unknown', unknownReason: 'read_failed', source: 'none', asOf: null }, /^Plan limit unknown\. Couldn’t check\./],
  ])('words the limit: %s', async (_name, quota, expected) => {
    providerQuota = quota;
    render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-presets-claude-code-quota')).textContent).toMatch(expected);
  });

  it('never words unknown as available, and exhausted only when the state says so', async () => {
    providerQuota = { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null };
    render(<HelperPresetsSection />);
    const text = (await screen.findByTestId('helper-presets-claude-code-quota')).textContent!;
    expect(text).not.toMatch(/available|reached/i);
  });

  it('marks only the exhausted group as having reached its limit and shows its reset', async () => {
    const shown = settings();
    const provider = shown.providers['claude-code'];
    if (!provider.autoEligible) throw new Error('Expected a preset provider');
    provider.pools = [
      { id: 'Gemini Models', quota: providerQuota },
      { id: 'Claude/GPT', quota: { ...providerQuota, state: 'exhausted', resetsAt: '2027-01-18T10:00:00.000Z',
        weekly: { usedPercent: 100, resetsAt: '2027-01-18T10:00:00.000Z', limitReached: true } } },
    ];
    app().getHelperRouting.mockResolvedValue(shown);
    render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-presets-claude-code-quota')).textContent).toMatch(/^Partially limited/);
    expect(screen.getByText(/Gemini Models: Limit available\. Weekly limit: 41% used\./)).toBeVisible();
    expect(screen.getByText(/Claude\/GPT: Limit reached\. Weekly limit: 100% used\. Resets /)).toBeTruthy();
  });

  it('shows each plan-limit pool on its own line, and a pool not used yet as unknown (#5689)', async () => {
    const shown = settings();
    const claude = shown.providers['claude-code'] as Extract<HelperRoutingSettings['providers'][string], { autoEligible: true }>;
    claude.pools = [
      { id: 'Gemini Models', quota: { ...providerQuota, state: 'exhausted', weekly: { usedPercent: 100, resetsAt: null, limitReached: true } } },
      { id: 'Claude and GPT models', untried: true, quota: { state: 'unknown', unknownReason: 'not_read', source: 'cli_query', asOf: '2027-01-15T08:00:00.000Z' } },
    ];
    app().getHelperRouting.mockResolvedValue(shown);
    render(<HelperPresetsSection />);
    await screen.findByTestId('helper-presets-claude-code-quota');
    const lines = screen.getAllByTestId('helper-presets-claude-code-pool').map((line) => line.textContent);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Gemini Models: Limit reached\. Weekly limit: 100% used\./);
    expect(lines[1]).toBe('Claude and GPT models: Not used yet, so its room is unknown.');
    expect(lines[1]).not.toMatch(/available/i);
  });

  it('shows no pool lines for a CLI with one pool', async () => {
    render(<HelperPresetsSection />);
    await screen.findByTestId('helper-presets-claude-code-quota');
    expect(screen.queryAllByTestId('helper-presets-claude-code-pool')).toHaveLength(0);
  });

  it('reads again while open, when the reading would be new, not sooner than the floor', async () => {
    vi.useFakeTimers();
    try {
      providerQuota = { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null, refreshAfterSeconds: 3 };
      render(<HelperPresetsSection />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(app().getHelperRouting).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(app().getHelperRouting).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(app().getHelperRouting).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves a new model with the revision it was made from, dropping a level it doesn\'t take', async () => {
    render(<HelperPresetsSection />);
    fireEvent.change(await screen.findByTestId('helper-preset-claude-code-hard-model'), { target: { value: 'sonnet' } });
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({
      revision: 'r1.0', cells: [{ provider: 'claude-code', difficulty: 'hard', model: 'sonnet', effort: null }],
    }));
    await waitFor(() => expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('sonnet'));
  });

  it('keeps a level the new model takes, and sets a level on its own', async () => {
    render(<HelperPresetsSection />);
    fireEvent.change(await screen.findByTestId('helper-preset-claude-code-hard-effort'), { target: { value: 'low' } });
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({
      revision: 'r1.0', cells: [{ provider: 'claude-code', difficulty: 'hard', model: 'opus', effort: 'low' }],
    }));
  });

  it('resets one cell or a provider, and only when there is something to reset', async () => {
    app().getHelperRouting.mockResolvedValue(settings({ source: 'custom', custom: { model: 'sonnet', effort: null } }));
    render(<HelperPresetsSection />);
    fireEvent.click(await screen.findByTestId('helper-preset-claude-code-hard-reset'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', reset: { provider: 'claude-code', difficulty: 'hard' } }));
    expect((screen.getByTestId('helper-preset-claude-code-easy-reset') as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect((screen.getByTestId('helper-presets-claude-code-reset') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('helper-presets-claude-code-reset'));
    await waitFor(() => expect(app().updateHelperRouting).toHaveBeenLastCalledWith({ revision: 'r2.0', reset: { provider: 'claude-code' } }));
  });

  it('says what is used when a saved choice is no longer offered, and when nothing is left', async () => {
    app().getHelperRouting.mockResolvedValue(settings({
      state: 'stale', staleReason: 'model_unavailable', custom: { model: 'gone', effort: 'high' }, fallback: 'builtin_preset',
    }));
    const { unmount } = render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-preset-claude-code-hard-note')).textContent).toBe('No longer offered. Using opus until you change it.');
    // The saved value stays on show, even though it isn't in the list.
    expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('gone');
    unmount();
    app().getHelperRouting.mockResolvedValue(settings({ state: 'stale', effective: null, custom: { model: 'gone', effort: 'high' } }));
    render(<HelperPresetsSection />);
    expect((await screen.findByTestId('helper-preset-claude-code-hard-note')).textContent).toContain('refused until you change it');
  });

  describe('Check again (#2786)', () => {
    const button = () => screen.getByRole('button', { name: /^(Check again|Checking…)$/ }) as HTMLButtonElement;
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    it('says what it is for in one sentence, and the ordinary read doesn\'t refresh', async () => {
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-presets-claude-code');
      expect(screen.getByText('Asks each CLI again for its models and limits, for after you sign in.')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();
      expect(app().getHelperRouting).toHaveBeenCalledWith();
    });

    it('asks with refresh, is busy until it answers, then shows the new state and saves nothing', async () => {
      // `stale` with no effective cell is the worst state the page can show. Whether
      // this is what the #2786 report showed isn't known: this pins the action only.
      app().getHelperRouting.mockResolvedValue(settings({ state: 'stale', staleReason: 'model_unavailable', effective: null, custom: { model: 'sonnet', effort: null } }));
      render(<HelperPresetsSection />);
      expect((await screen.findByTestId('helper-preset-claude-code-hard-note')).textContent).toContain('refused until you change it');

      const answer = deferred<HelperRoutingSettings>();
      app().getHelperRouting.mockReturnValue(answer.promise);
      fireEvent.click(button());
      await waitFor(() => expect(app().getHelperRouting).toHaveBeenLastCalledWith({ refresh: true }));
      expect(button().disabled).toBe(true);
      expect(button().getAttribute('aria-busy')).toBe('true');
      expect(button().textContent).toBe('Checking…');
      expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).disabled).toBe(true);

      await act(async () => { answer.resolve(settings({ state: 'valid', source: 'custom', effective: { model: 'sonnet', effort: null }, custom: { model: 'sonnet', effort: null } }, 'r1.1')); });
      expect(screen.queryByTestId('helper-preset-claude-code-hard-note')).toBeNull();
      expect(button().disabled).toBe(false);
      expect(button().textContent).toBe('Check again');
      expect(app().updateHelperRouting).not.toHaveBeenCalled();
    });

    it('a later save uses the revision the check brought back', async () => {
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-presets-claude-code');
      app().getHelperRouting.mockResolvedValue(settings({}, 'r1.1'));
      fireEvent.click(button());
      await waitFor(() => expect(button().disabled).toBe(false));
      fireEvent.change(screen.getByTestId('helper-preset-claude-code-hard-effort'), { target: { value: 'low' } });
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith(expect.objectContaining({ revision: 'r1.1' })));
    });

    it('shows a failure the way the page does, and keeps what it had', async () => {
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-presets-claude-code');
      app().getHelperRouting.mockRejectedValue(new Error('main went away'));
      fireEvent.click(button());
      expect((await screen.findByTestId('helper-presets-error')).textContent).toBe('Couldn’t check again. main went away');
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByTestId('helper-presets-claude-code')).toBeTruthy();
      expect(button().disabled).toBe(false);
    });

    it('a timed read that overlapped it can\'t put the old state back', async () => {
      vi.useFakeTimers();
      try {
        providerQuota = { state: 'unknown', unknownReason: 'not_read', source: 'none', asOf: null, refreshAfterSeconds: 5 };
        render(<HelperPresetsSection />);
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });

        const timed = deferred<HelperRoutingSettings>();
        app().getHelperRouting.mockReturnValueOnce(timed.promise);
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
        expect(app().getHelperRouting).toHaveBeenCalledTimes(2);

        const checked = deferred<HelperRoutingSettings>();
        app().getHelperRouting.mockReturnValueOnce(checked.promise);
        await act(async () => { fireEvent.click(button()); });
        await act(async () => { checked.resolve(settings({ state: 'valid', source: 'custom', effective: { model: 'sonnet', effort: null }, custom: { model: 'sonnet', effort: null } })); });
        expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('sonnet');

        await act(async () => { timed.resolve(settings({ state: 'stale', staleReason: 'model_unavailable', effective: null, custom: { model: 'gone', effort: null } })); });
        expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('sonnet');
        expect(screen.queryByTestId('helper-preset-claude-code-hard-note')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('Reset still removes the override and doesn\'t ask the CLIs again', async () => {
      app().getHelperRouting.mockResolvedValue(settings({ source: 'custom', custom: { model: 'sonnet', effort: null } }));
      render(<HelperPresetsSection />);
      fireEvent.click(await screen.findByTestId('helper-preset-claude-code-hard-reset'));
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', reset: { provider: 'claude-code', difficulty: 'hard' } }));
      expect(app().getHelperRouting).not.toHaveBeenCalledWith({ refresh: true });
    });
  });

  describe('Minimum and maximum (#3044)', () => {
    const select = (id: string) => screen.getByTestId(id) as HTMLSelectElement;

    it('lists them around the difficulties, following Easy and Hard until one is picked', async () => {
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-presets-claude-code');
      const rows = screen.getAllByTestId(/^helper-preset-claude-code-[a-z]+$/).map((row) => row.dataset.testid);
      expect(rows).toEqual(['minimum', 'easy', 'medium', 'hard', 'maximum'].map((level) => `helper-preset-claude-code-${level}`));
      expect(select('helper-preset-claude-code-minimum-model').value).toBe('');
      expect(select('helper-preset-claude-code-minimum-model').selectedOptions[0].textContent).toBe('Same as Easy (Opus)');
      expect(select('helper-preset-claude-code-maximum-model').selectedOptions[0].textContent).toBe('Same as Hard (Opus)');
      expect(select('helper-preset-claude-code-minimum-effort').value).toBe('high');
      expect((screen.getByTestId('helper-preset-claude-code-minimum-reset') as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText(/Minimum and Maximum follow Easy and Hard until set/)).toBeTruthy();
      // The difficulties have no follow choice.
      expect([...select('helper-preset-claude-code-easy-model').options].map((o) => o.value)).toEqual(['opus', 'sonnet']);
    });

    it('picking a model saves the minimum as its own choice', async () => {
      render(<HelperPresetsSection />);
      fireEvent.change(await screen.findByTestId('helper-preset-claude-code-minimum-model'), { target: { value: 'sonnet' } });
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({
        revision: 'r1.0', cells: [{ provider: 'claude-code', difficulty: 'minimum', model: 'sonnet', effort: null }],
      }));
    });

    it('a level while following saves the followed model with it', async () => {
      render(<HelperPresetsSection />);
      fireEvent.change(await screen.findByTestId('helper-preset-claude-code-maximum-effort'), { target: { value: 'low' } });
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({
        revision: 'r1.0', cells: [{ provider: 'claude-code', difficulty: 'maximum', model: 'opus', effort: 'low' }],
      }));
    });

    it('a saved one shows its model, and Same as Easy or Reset puts it back', async () => {
      const own = { minimum: { source: 'custom' as const, custom: { model: 'sonnet', effort: null }, effective: { model: 'sonnet', effort: null }, follows: undefined } };
      app().getHelperRouting.mockResolvedValue(settings({}, 'r1.0', own));
      render(<HelperPresetsSection />);
      const model = await screen.findByTestId('helper-preset-claude-code-minimum-model') as HTMLSelectElement;
      expect(model.value).toBe('sonnet');
      expect(model.options[0].textContent).toBe('Same as Easy');
      expect((screen.getByTestId('helper-presets-claude-code-reset') as HTMLButtonElement).disabled).toBe(false);
      fireEvent.change(model, { target: { value: '' } });
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', reset: { provider: 'claude-code', difficulty: 'minimum' } }));
    });

    it('says what is used when a saved maximum is no longer offered', async () => {
      app().getHelperRouting.mockResolvedValue(settings({}, 'r1.0', {
        maximum: { state: 'stale', staleReason: 'model_unavailable', source: 'custom', custom: { model: 'gone', effort: null }, fallback: 'builtin_preset' },
      }));
      render(<HelperPresetsSection />);
      expect((await screen.findByTestId('helper-preset-claude-code-maximum-note')).textContent).toBe('No longer offered. Using opus until you change it.');
      expect(select('helper-preset-claude-code-maximum-model').value).toBe('gone');
      expect((screen.getByTestId('helper-preset-claude-code-maximum-reset') as HTMLButtonElement).disabled).toBe(false);
    });
  });

  describe('Copilot (#3085)', () => {
    const copilotWith = (cells: Partial<Record<'minimum' | 'easy' | 'medium' | 'hard' | 'maximum', Partial<PresetCellView>>>) => {
      const shown = settings();
      const copilot = shown.providers['copilot-cli'];
      if (!copilot.autoEligible) throw new Error('eligible');
      for (const [level, fields] of Object.entries(cells)) Object.assign(copilot.cells[level as 'easy'], fields);
      return shown;
    };

    it('lists all five levels under Copilot and explains its unknown-quota last-resort role', async () => {
      render(<HelperPresetsSection />);
      expect((await screen.findByTestId('helper-presets-copilot-cli')).textContent).toContain('Copilot');
      const rows = screen.getAllByTestId(/^helper-preset-copilot-cli-[a-z]+$/).map((row) => row.dataset.testid);
      expect(rows).toEqual(['minimum', 'easy', 'medium', 'hard', 'maximum'].map((level) => `helper-preset-copilot-cli-${level}`));
      expect((screen.getByTestId('helper-preset-copilot-cli-minimum-model') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Same as Easy (Claude Sonnet 5.5)');
      expect((screen.getByTestId('helper-preset-copilot-cli-maximum-model') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Same as Hard (Claude Sonnet 5.5)');
      expect(screen.queryByTestId('helper-presets-copilot-cli-not-candidate')).toBeNull();
      expect(screen.getByText("Copilot's quota is unknown, so Smart routing picks it only when no other CLI is eligible.")).toBeTruthy();
      expect((screen.getByTestId('helper-preset-copilot-cli-hard-effort') as HTMLSelectElement).value).toBe('medium');
    });

    it('allows Copilot by default and saves the opt-out with the current revision without enabling Auto', async () => {
      const saved = { ...settings({}, 'r2.0'), copilotAuto: false };
      app().updateHelperRouting.mockResolvedValue({ ok: true, settings: saved });
      render(<HelperPresetsSection />);
      const toggle = await screen.findByTestId('helper-presets-copilot-auto');
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      fireEvent.click(toggle);
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', copilotAuto: false }));
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
      expect(screen.getByTestId('helper-presets-auto').getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenLastCalledWith({ revision: 'r2.0', copilotAuto: true }));
    });

    it('says a model has no effort levels instead of offering choices', async () => {
      const none = { custom: { model: 'claude-haiku-4.5', effort: null }, effective: { model: 'claude-haiku-4.5', effort: null }, source: 'custom' as const };
      app().getHelperRouting.mockResolvedValue(copilotWith({ easy: none }));
      render(<HelperPresetsSection />);
      const cellText = await screen.findByTestId('helper-preset-copilot-cli-easy-effort-none');
      expect(cellText.textContent).toBe('No effort levels');
      expect(screen.queryByTestId('helper-preset-copilot-cli-easy-effort')).toBeNull();
      expect(screen.queryByTestId('helper-preset-copilot-cli-easy-note')).toBeNull();
      // Other rows still offer their model's levels.
      expect(screen.getByTestId('helper-preset-copilot-cli-medium-effort')).toBeTruthy();
    });

    it('picking a model with no levels saves it with no effort', async () => {
      render(<HelperPresetsSection />);
      fireEvent.change(await screen.findByTestId('helper-preset-copilot-cli-hard-model'), { target: { value: 'claude-haiku-4.5' } });
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({
        revision: 'r1.0', cells: [{ provider: 'copilot-cli', difficulty: 'hard', model: 'claude-haiku-4.5', effort: null }],
      }));
    });

    it('still shows a saved level on a model the list gives none', async () => {
      const saved = { custom: { model: 'claude-haiku-4.5', effort: 'low' }, effective: { model: 'claude-haiku-4.5', effort: 'low' }, source: 'custom' as const };
      app().getHelperRouting.mockResolvedValue(copilotWith({ hard: saved }));
      render(<HelperPresetsSection />);
      expect((await screen.findByTestId('helper-preset-copilot-cli-hard-effort') as HTMLSelectElement).value).toBe('low');
      expect(screen.queryByTestId('helper-preset-copilot-cli-hard-effort-none')).toBeNull();
    });

    it('resets a Copilot cell like the others', async () => {
      app().getHelperRouting.mockResolvedValue(copilotWith({ maximum: { source: 'custom', custom: { model: 'claude-sonnet-5.5', effort: 'high' }, follows: undefined } }));
      render(<HelperPresetsSection />);
      fireEvent.click(await screen.findByTestId('helper-preset-copilot-cli-maximum-reset'));
      await waitFor(() => expect(app().updateHelperRouting).toHaveBeenCalledWith({ revision: 'r1.0', reset: { provider: 'copilot-cli', difficulty: 'maximum' } }));
    });
  });

  it('shows a stale write\'s sentence and the fresh values, and doesn\'t retry', async () => {
    app().updateHelperRouting.mockResolvedValue({
      ok: false, code: 'helper_routing_stale', message: 'These presets changed since this page loaded.',
      settings: settings({ source: 'custom', custom: { model: 'sonnet', effort: null } }, 'r5.0'),
    });
    render(<HelperPresetsSection />);
    fireEvent.change(await screen.findByTestId('helper-preset-claude-code-hard-effort'), { target: { value: 'low' } });
    expect((await screen.findByTestId('helper-presets-error')).textContent).toContain('changed since this page loaded');
    await waitFor(() => expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('sonnet'));
    expect(app().updateHelperRouting).toHaveBeenCalledTimes(1);
  });
});

describe('Local preset benchmark preview (#6101)', () => {
  it.each([true, false])('jumps to the preset without another read or write (reduced motion: %s)', async (reducedMotion) => {
    const matchMedia = vi.fn<(query: string) => { matches: boolean }>().mockReturnValue({ matches: reducedMotion });
    vi.stubGlobal('matchMedia', matchMedia);
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    try {
      render(<HelperPresetsSection />);
      const chart = within(await screen.findByTestId('helper-pareto-chart'));
      expect(app().getHelperRouting).toHaveBeenCalledTimes(1);
      expect(app().updateHelperRouting).not.toHaveBeenCalled();
      fireEvent.change(chart.getByRole('combobox', { name: 'Benchmark' }), { target: { value: 'terminal-bench-4.1' } });
      fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
      const row = within(chart.getByTestId('helper-pareto-row-claude-code-hard'));
      fireEvent.click(row.getByRole('button', { name: 'Inspect Claude Code Hard' }));
      const panel = within(chart.getByRole('region', { name: /^Preset inspection/ }));
      fireEvent.click(panel.getByRole('button', { name: 'Go to preset: Claude Code Hard' }));
      expect(screen.getByTestId('helper-preset-claude-code-hard-model')).toHaveFocus();
      expect(matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
      expect(scroll).toHaveBeenCalledWith({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
      expect(app().getHelperRouting).toHaveBeenCalledTimes(1);
      expect(app().updateHelperRouting).not.toHaveBeenCalled();
    } finally {
      scroll.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([['easy', 'minimum'], ['hard', 'maximum']] as const)('previews %s and its linked %s while saving and reconciles to the response', async (tier, linked) => {
    let finish!: (result: HelperRoutingUpdateResult) => void;
    app().updateHelperRouting.mockReturnValue(new Promise<HelperRoutingUpdateResult>((resolve) => { finish = resolve; }));
    render(<HelperPresetsSection />);
    fireEvent.click(within(await screen.findByTestId('helper-pareto-chart')).getByRole('button', { name: 'Show data' }));
    fireEvent.change(screen.getByTestId(`helper-preset-claude-code-${tier}-model`), { target: { value: 'sonnet' } });
    expect(screen.getByText('Previewing unsaved change…')).toBeVisible();
    const editedRow = screen.getByTestId(`helper-pareto-row-claude-code-${tier}`);
    const linkedRow = screen.getByTestId(`helper-pareto-row-claude-code-${linked}`);
    for (const item of [editedRow, linkedRow]) {
      expect(item).toHaveTextContent('Effective: sonnet');
      expect(item).toHaveTextContent('Pending preview');
    }
    const response = settings({}, 'r2.0');
    const claude = response.providers['claude-code'];
    if (!claude.autoEligible) throw new Error('Expected Claude presets');
    const saved = { model: 'sonnet', effort: 'medium' };
    claude.cells[tier] = cell({ effective: saved, custom: saved, source: 'custom' });
    claude.cells[linked] = cell({ effective: saved, follows: tier });
    await act(async () => { finish({ ok: true, settings: response }); });
    expect(editedRow).toHaveTextContent('Saved: sonnet · medium');
    expect(linkedRow).toHaveTextContent('Effective: sonnet · medium');
    expect(screen.queryByText('Previewing unsaved change…')).toBeNull();
    expect(screen.queryAllByText('Pending preview')).toHaveLength(0);
    expect(app().updateHelperRouting).toHaveBeenCalledTimes(1);
    expect(app().getHelperRouting).toHaveBeenCalledTimes(1);
  });

  it.each(['rejected', 'stale'])('removes a linked reset preview after a %s save', async (outcome) => {
    let finish!: (result: HelperRoutingUpdateResult) => void;
    let fail!: (error: Error) => void;
    app().updateHelperRouting.mockReturnValue(new Promise<HelperRoutingUpdateResult>((resolve, reject) => { finish = resolve; fail = reject; }));
    const custom = { model: 'sonnet', effort: 'medium' };
    const maximum = cell({ custom, effective: custom, source: 'custom', follows: undefined });
    app().getHelperRouting.mockResolvedValue(settings({}, 'r1.0', { maximum }));
    render(<HelperPresetsSection />);
    fireEvent.click(within(await screen.findByTestId('helper-pareto-chart')).getByRole('button', { name: 'Show data' }));
    fireEvent.click(screen.getByTestId('helper-preset-claude-code-maximum-reset'));
    const row = screen.getByTestId('helper-pareto-row-claude-code-maximum');
    expect(row).toHaveTextContent('Saved: sonnet · medium');
    expect(row).toHaveTextContent('Effective: opus · high');
    expect(row).toHaveTextContent('Follows Hard');
    await act(async () => {
      if (outcome === 'rejected') fail(new Error('Save rejected'));
      else finish({ ok: false, code: 'helper_routing_stale', message: 'Stale revision', settings: settings({}, 'r2.0') });
    });
    expect(screen.getByTestId('helper-presets-error')).toHaveTextContent(outcome === 'rejected' ? 'Save rejected' : 'Stale revision');
    expect(row).not.toHaveTextContent('Pending preview');
    expect(row).toHaveTextContent(outcome === 'rejected' ? 'Effective: sonnet · medium' : 'Effective: opus · high');
    expect(app().updateHelperRouting).toHaveBeenCalledTimes(1);
  });
});

describe('Auto-optimize', () => {
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  const PROPOSED = [
    ['minimum', 'claude-sonnet-5-6', 'low'], ['easy', 'claude-sonnet-5-6', 'medium'], ['medium', 'claude-sonnet-5-6', 'high'],
    ['hard', 'claude-opus-5-6', 'low'], ['maximum', 'claude-opus-5-6', 'xhigh'],
  ] as const;

  function benchmarked(revision = 'r1.0', optimized = false): HelperRoutingSettings {
    const shown = settings({}, revision);
    const claude = shown.providers['claude-code'];
    if (!claude.autoEligible) throw new Error('Expected Claude presets');
    claude.choices.models = ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6']
      .map((id) => ({ id, label: id, efforts: id === 'claude-opus-5-5' ? ['high'] : efforts }));
    for (const [tier, model, effort] of PROPOSED) {
      const before = { model: 'claude-opus-5-5', effort: 'high' };
      claude.cells[tier] = optimized
        ? cell({ effective: { model, effort }, custom: { model, effort }, source: 'custom', builtin: before })
        : cell({ ...claude.cells[tier], effective: before, builtin: before });
    }
    return shown;
  }

  const open = async () => {
    render(<HelperPresetsSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Auto-optimize' }));
    return within(screen.getByRole('region', { name: 'Review Auto-optimize changes' }));
  };
  const chart = () => within(screen.getByTestId('helper-pareto-chart'));

  beforeEach(() => { app().getHelperRouting.mockResolvedValue(benchmarked()); });

  it('shows every change before saving anything, and Cancel discards it', async () => {
    const review = await open();
    expect(app().updateHelperRouting).not.toHaveBeenCalled();
    expect(review.getByRole('heading', { name: 'Review Auto-optimize changes' })).toHaveFocus();
    for (const [tier, model, effort] of PROPOSED) {
      expect(review.getByTestId(`helper-optimize-claude-code-${tier}`)).toHaveTextContent(`claude-opus-5-5 · high → changes to ${model} · ${effort}`);
    }
    expect(review.getByTestId('helper-optimize-claude-code-minimum')).toHaveTextContent('Rubric score: 36.3% → 42.1% (+5.8 pp) · Approx. cost/task: $2.42 → $0.48 (−$1.94)');
    expect(review.getByText('Not benchmarked here, so left unchanged: Copilot.')).toBeVisible();
    expect(chart().getByTestId('helper-pareto-current-path')).toHaveAttribute('data-provider', 'claude-code');
    expect(chart().getByRole('status')).toHaveTextContent('Previewing Auto-optimize. Nothing is saved yet.');

    fireEvent.click(review.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('helper-optimize-preview')).toBeNull();
    expect(chart().queryByTestId('helper-pareto-current-path')).toBeNull();
    expect(screen.getByRole('button', { name: 'Auto-optimize' })).toHaveFocus();
    expect(app().updateHelperRouting).not.toHaveBeenCalled();
    expect(app().getHelperRouting).toHaveBeenCalledTimes(1);
  });

  it('applies every change in one save, closes, and then has nothing left to change', async () => {
    app().updateHelperRouting.mockResolvedValue({ ok: true, settings: benchmarked('r2.0', true) });
    const review = await open();
    fireEvent.click(review.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.queryByTestId('helper-optimize-preview')).toBeNull());
    expect(app().updateHelperRouting).toHaveBeenCalledTimes(1);
    expect(app().updateHelperRouting).toHaveBeenCalledWith({
      revision: 'r1.0', cells: PROPOSED.map(([difficulty, model, effort]) => ({ provider: 'claude-code', difficulty, model, effort })),
    });
    expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('claude-opus-5-6');
    fireEvent.click(screen.getByRole('button', { name: 'Auto-optimize' }));
    expect(screen.getByTestId('helper-optimize-preview')).toHaveTextContent('there is nothing to change');
    expect(screen.getByTestId('helper-optimize-notes')).toHaveTextContent('Already optimal: Claude Code.');
    expect(screen.getByTestId('helper-optimize-apply')).toBeDisabled();
  });

  it.each(['refused', 'failed'])('keeps the review open and the presets unchanged when the save is %s', async (outcome) => {
    if (outcome === 'refused') app().updateHelperRouting.mockResolvedValue({ ok: false, code: 'helper_routing_stale', message: 'These presets changed.', settings: benchmarked('r5.0') });
    else app().updateHelperRouting.mockRejectedValue(new Error('main went away'));
    const review = await open();
    fireEvent.click(review.getByRole('button', { name: 'Apply' }));
    expect(await review.findByRole('alert')).toHaveTextContent(outcome === 'refused' ? 'These presets changed.' : 'main went away');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect((screen.getByTestId('helper-preset-claude-code-hard-model') as HTMLSelectElement).value).toBe('claude-opus-5-5');
    expect(review.getByRole('button', { name: 'Apply' })).toBeEnabled();
    expect(app().updateHelperRouting).toHaveBeenCalledTimes(1);
  });

  it('follows the selected benchmark while the review is open', async () => {
    const review = await open();
    const select = (value: string) => fireEvent.change(chart().getByRole('combobox', { name: 'Benchmark' }), { target: { value } });
    const hard = () => review.getByTestId('helper-optimize-claude-code-hard');
    select('terminal-bench-4.1');
    // Only Sonnet 5.6 and Opus 5.6 at max are both offered and measured here.
    expect(hard()).toHaveTextContent('claude-opus-5-5 · high → changes to claude-opus-5-6 · max');
    expect(hard()).toHaveTextContent('Resolution rate: Unavailable → 70.3% ± 2.3 pp · Approx. cost/task: Unavailable → $11.27');
    expect(review.getByTestId('helper-optimize-claude-code-easy')).toHaveTextContent('changes to claude-sonnet-5-6 · max');
    expect(review.getByRole('button', { name: 'Apply' })).toBeEnabled();
    select('swe-bench-verified-mini');
    expect(review.queryByTestId('helper-optimize-claude-code-hard')).toBeNull();
    expect(screen.getByTestId('helper-optimize-preview')).toHaveTextContent('SWE-bench Verified mini-SWE-agent bash-only. It has no results for the models your CLIs offer');
    expect(review.getByRole('button', { name: 'Apply' })).toBeDisabled();
    expect(chart().queryByTestId('helper-pareto-current-path')).toBeNull();
    select('frontiercode-2.0');
    expect(hard()).toHaveTextContent('claude-opus-5-5 · high → changes to claude-opus-5-6 · low');
    expect(app().updateHelperRouting).not.toHaveBeenCalled();
  });

  it('is disabled when no CLI offers a benchmarked model', async () => {
    app().getHelperRouting.mockResolvedValue(settings());
    render(<HelperPresetsSection />);
    expect(await screen.findByRole('button', { name: 'Auto-optimize' })).toBeDisabled();
  });

  describe('Tuning one CLI on the chart (#6238)', () => {
    it('saves a clicked result for the chosen difficulty, with the revision it was made from', async () => {
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-pareto-chart');
      expect(chart().queryAllByTestId('helper-pareto-landscape-point')).toHaveLength(0);
      fireEvent.click(chart().getByRole('tab', { name: 'Claude Code' }));
      fireEvent.click(within(chart().getByRole('group', { name: 'Difficulty to assign' })).getByRole('button', { name: /^Medium/ }));
      fireEvent.click(chart().getByRole('button', { name: /^Benchmark result: claude-sonnet-5.6, high effort/ }));
      expect(app().updateHelperRouting).toHaveBeenCalledTimes(1);
      expect(app().updateHelperRouting).toHaveBeenCalledWith({
        revision: 'r1.0', cells: [{ provider: 'claude-code', difficulty: 'medium', model: 'claude-sonnet-5-6', effort: 'high' }],
      });
      await waitFor(() => expect(chart().getByRole('status')).toHaveTextContent('Claude Code Medium now uses claude-sonnet-5-6 · high.'));
    });

    it('keeps Copilot in the overview, with its coverage, while its last-resort switch is off', async () => {
      app().getHelperRouting.mockResolvedValue({ ...benchmarked(), copilotAuto: false });
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-pareto-chart');
      const card = chart().getByRole('button', { name: /^Copilot.*Coverage/ });
      expect(card).toHaveAttribute('aria-pressed', 'true');
      expect(card).toHaveTextContent('Excluded from Auto');
    });

    it('opens the Auto-optimize review from the alert, for only the CLI being tuned', async () => {
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-pareto-chart');
      const alert = () => within(chart().getByTestId('helper-pareto-alert'));
      fireEvent.click(alert().getByRole('button', { name: 'Tune Claude Code' }));
      fireEvent.click(alert().getByRole('button', { name: 'Preview Auto-optimize' }));
      expect(screen.getByTestId('helper-optimize-claude-code-hard')).toBeVisible();
      expect(screen.getByTestId('helper-optimize-notes')).not.toHaveTextContent('Copilot');
      expect(alert().queryByRole('button', { name: 'Preview Auto-optimize' })).toBeNull();
      fireEvent.click(chart().getByRole('tab', { name: 'All providers' }));
      expect(screen.getByTestId('helper-optimize-notes')).toHaveTextContent('Copilot');
      expect(app().updateHelperRouting).not.toHaveBeenCalled();
    });

    it('drops the alert once the presets are optimal', async () => {
      app().getHelperRouting.mockResolvedValue(benchmarked('r2.0', true));
      render(<HelperPresetsSection />);
      await screen.findByTestId('helper-pareto-chart');
      expect(chart().queryByTestId('helper-pareto-alert')).toBeNull();
    });
  });
});
