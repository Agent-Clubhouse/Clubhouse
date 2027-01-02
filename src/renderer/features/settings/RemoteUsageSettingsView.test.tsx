import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageSummary } from '../../../shared/usage-summary';
import { useUIStore } from '../../stores/uiStore';
import { RemoteUsageSettingsView } from './RemoteUsageSettingsView';
import type { RemotePageProps } from './remotePageParts';

const BASE_PAGE: RemotePageProps = {
  satelliteId: 'mini',
  fingerprint: 'fp-mini',
  hostName: 'Mac Mini',
  connected: true,
  generation: 1,
};

function makeRollup(turns: number, input = 12_000, output = 3_000) {
  return {
    turns,
    turnsWithoutUsage: 0,
    turnsWithoutId: 0,
    input,
    cachedInput: 4_000,
    cacheWrite: 1_000,
    output,
    reasoning: 500,
    uncachedInput: input - 4_000,
    missing: {},
    sources: { log: turns },
  };
}

function makeSummary(overrides: Partial<UsageSummary> = {}): UsageSummary {
  const now = Date.now();
  return {
    days: 1,
    since: '2026-12-10',
    providers: [
      {
        id: 'codex-cli',
        name: 'Codex',
        quotaKind: 'reader',
        quota: {
          state: 'known',
          source: 'cli_query',
          asOf: new Date(now - 2 * 60_000).toISOString(),
          weekly: { usedPercent: 35, resetsAt: new Date(now + 2 * 86_400_000).toISOString() },
          fiveHour: { usedPercent: 12, resetsAt: new Date(now + 3_600_000).toISOString() },
        },
        usage: makeRollup(5),
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        quotaKind: 'reader',
        quota: {
          state: 'unknown',
          unknownReason: 'not_applicable',
          source: 'cli_query',
          asOf: new Date(now).toISOString(),
        },
      },
    ],
    roles: [
      { role: 'dispatcher', ...makeRollup(2, 5_000, 1_000) },
      { role: 'helper', ...makeRollup(3, 7_000, 2_000) },
    ],
    otherProviders: [],
    noLines: false,
    linesRecorded: true,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  useUIStore.setState({ settingsSubPage: 'usage' });
  window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async () => makeSummary());
});

afterEach(() => {
  cleanup();
});

describe('RemoteUsageSettingsView', () => {
  it('shows reconnect status, disables controls, and skips reads when disconnected', () => {
    render(<RemoteUsageSettingsView {...BASE_PAGE} connected={false} />);

    expect(screen.getByText('Reconnect to Mac Mini to read its usage summary.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Today' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Last 7 days' })).toBeDisabled();
    expect(window.clubhouse.annexClient.appGetUsageSummary).not.toHaveBeenCalled();
  });

  it('shows loading state while fetching, then renders provider quotas, token totals, and role breakdown', async () => {
    const req = deferred<UsageSummary>();
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(() => req.promise);

    render(<RemoteUsageSettingsView {...BASE_PAGE} />);

    expect(screen.getByText('Reading usage summary from Mac Mini…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByText('Refreshing…')).toBeInTheDocument();

    await act(async () => {
      req.resolve(makeSummary());
      await Promise.resolve();
    });

    expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '35');
    expect(screen.getByRole('meter', { name: 'Codex 5-hour limit' })).toHaveAttribute('aria-valuenow', '12');
    expect(screen.getByText(/5 turns, 12K input/)).toBeInTheDocument();
    expect(screen.getByText('No recorded turns in this period.')).toBeInTheDocument();
    expect(screen.getByText('By role')).toBeInTheDocument();
    expect(screen.getByText('Dispatcher')).toBeInTheDocument();
    expect(screen.getByText('Helpers')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  it('renders empty-usage and logging-off notices and omits By role when roles are empty', async () => {
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async () => makeSummary({
      linesRecorded: false,
      noLines: true,
      since: '2026-12-01',
      providers: [{ id: 'codex-cli', name: 'Codex', quotaKind: 'reader' }],
      roles: [],
    }));

    render(<RemoteUsageSettingsView {...BASE_PAGE} />);

    expect(await screen.findByText('Usage logging is currently off on Mac Mini, so new turns are not being recorded.')).toBeInTheDocument();
    expect(screen.getByText('No usage lines were found on Mac Mini since 2026-12-01.')).toBeInTheDocument();
    expect(screen.getByText('No recorded turns in this period.')).toBeInTheDocument();
    expect(screen.queryByText('By role')).not.toBeInTheDocument();
  });

  it('switches usage windows between Today and Last 7 days and refreshes quota explicitly', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(makeSummary({ days: 1 }))
      .mockResolvedValueOnce(makeSummary({ days: 7, since: '2026-12-04' }))
      .mockResolvedValueOnce(makeSummary({ days: 7, since: '2026-12-04' }));
    window.clubhouse.annexClient.appGetUsageSummary = read;

    render(<RemoteUsageSettingsView {...BASE_PAGE} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });
    expect(read).toHaveBeenLastCalledWith('fp-mini', 1, undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('fp-mini', 7, undefined));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('fp-mini', 7, { refreshQuota: true }));
  });

  it('shows error banner on failed read, preserves last known bars with refresh warning, and recovers on retry', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(makeSummary())
      .mockRejectedValueOnce(new Error('host timeout'))
      .mockResolvedValueOnce(makeSummary({
        providers: [{
          id: 'codex-cli',
          name: 'Codex',
          quotaKind: 'reader',
          quota: {
            state: 'known',
            source: 'cli_query',
            asOf: new Date().toISOString(),
            weekly: { usedPercent: 50, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
          },
          usage: makeRollup(6),
        }],
      }));
    window.clubhouse.annexClient.appGetUsageSummary = read;

    render(<RemoteUsageSettingsView {...BASE_PAGE} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not read usage summary on Mac Mini.');
    const codexQuota = screen.getByTestId('usage-quota-codex-cli');
    expect(codexQuota).toHaveTextContent('35% used');
    expect(codexQuota).toHaveTextContent('couldn’t refresh');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '50'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(codexQuota).not.toHaveTextContent('couldn’t refresh');
  });

  it('retains failed-refresh warning across cached period switches until newer quota evidence arrives', async () => {
    const staleAsOf = new Date(Date.now() - 600_000).toISOString();
    const cachedSummary = makeSummary({
      providers: [{
        id: 'codex-cli',
        name: 'Codex',
        quotaKind: 'reader',
        quota: {
          state: 'known',
          source: 'cli_query',
          asOf: staleAsOf,
          weekly: { usedPercent: 35, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        },
      }],
    });
    const failedRefresh = makeSummary({
      providers: [{
        id: 'codex-cli',
        name: 'Codex',
        quotaKind: 'reader',
        quota: { state: 'unknown', unknownReason: 'read_failed', source: 'cli_query', asOf: null },
      }],
    });
    const newerSummary = makeSummary({
      providers: [{
        id: 'codex-cli',
        name: 'Codex',
        quotaKind: 'reader',
        quota: {
          state: 'known',
          source: 'cli_query',
          asOf: new Date(Date.now() + 5_000).toISOString(),
          weekly: { usedPercent: 45, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        },
      }],
    });

    window.clubhouse.annexClient.appGetUsageSummary = vi.fn()
      .mockResolvedValueOnce(cachedSummary)
      .mockResolvedValueOnce(failedRefresh)
      .mockResolvedValueOnce(cachedSummary)
      .mockResolvedValueOnce(newerSummary);

    render(<RemoteUsageSettingsView {...BASE_PAGE} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('couldn’t refresh'));

    // Switching to 7 days returns the same older cached reading -> warning stays.
    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appGetUsageSummary).toHaveBeenLastCalledWith('fp-mini', 7, undefined));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    expect(screen.getByTestId('usage-quota-codex-cli')).toHaveTextContent('couldn’t refresh');

    // Switching back to Today with newer asOf clears the warning.
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '45'));
    expect(screen.getByTestId('usage-quota-codex-cli')).not.toHaveTextContent('couldn’t refresh');
  });

  it('drops stale responses when switching period, host fingerprint, or connection generation mid-flight', async () => {
    const day1Read = deferred<UsageSummary>();
    const day7Read = deferred<UsageSummary>();
    const studioRead = deferred<UsageSummary>();
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn()
      .mockReturnValueOnce(day1Read.promise)
      .mockReturnValueOnce(day7Read.promise)
      .mockReturnValueOnce(studioRead.promise);

    const { rerender } = render(<RemoteUsageSettingsView {...BASE_PAGE} />);

    // Switch window before Today finishes.
    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));

    await act(async () => {
      day1Read.resolve(makeSummary({ noLines: true, since: '2026-01-01', providers: [] }));
      await Promise.resolve();
    });
    expect(screen.queryByText(/2026-01-01/)).not.toBeInTheDocument();

    await act(async () => {
      day7Read.resolve(makeSummary({ noLines: true, since: '2026-12-04', providers: [] }));
      await Promise.resolve();
    });
    expect(screen.getByText('No usage lines were found on Mac Mini since 2026-12-04.')).toBeInTheDocument();

    // Switch host -> resets previous summary immediately and renders new host.
    rerender(
      <RemoteUsageSettingsView
        satelliteId="studio"
        fingerprint="fp-studio"
        hostName="Mac Studio"
        connected
        generation={1}
      />,
    );
    expect(screen.queryByText(/2026-12-04/)).not.toBeInTheDocument();
    expect(screen.getByText('Reading usage summary from Mac Studio…')).toBeInTheDocument();

    await act(async () => {
      studioRead.resolve(makeSummary({ noLines: true, since: '2026-12-10', providers: [] }));
      await Promise.resolve();
    });
    expect(screen.getByText('No usage lines were found on Mac Studio since 2026-12-10.')).toBeInTheDocument();
  });

  it('navigates to Dispatcher and Smart routing settings via Available remotely shortcuts', async () => {
    render(<RemoteUsageSettingsView {...BASE_PAGE} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });

    expect(screen.getByText("Today's reported Dispatcher usage for Mac Mini is on its Dispatcher page.")).toBeInTheDocument();
    expect(screen.getByText('Helper provider quota for Mac Mini is on its Smart routing page.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open Dispatcher' }));
    expect(useUIStore.getState().settingsSubPage).toBe('dispatcher');

    fireEvent.click(screen.getByRole('button', { name: 'Open Smart routing' }));
    expect(useUIStore.getState().settingsSubPage).toBe('smart-selection');
  });

  it('redacts private model window names in remote plan-limit meters', async () => {
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async () => makeSummary({
      providers: [{
        id: 'codex-cli',
        name: 'Codex',
        quotaKind: 'reader',
        quota: {
          state: 'known',
          source: 'cli_query',
          asOf: new Date().toISOString(),
          modelWindows: [{ name: 'SECRET_INTERNAL_MODEL', usedPercent: 60, resetsAt: null }],
        },
      }],
    }));

    render(<RemoteUsageSettingsView {...BASE_PAGE} />);
    const meter = await screen.findByRole('meter', { name: 'Codex Model 1 weekly limit' });
    expect(meter).toHaveAttribute('aria-valuenow', '60');
    expect(within(screen.getByTestId('usage-quota-codex-cli')).queryByText(/SECRET_INTERNAL_MODEL/)).not.toBeInTheDocument();
  });
});
