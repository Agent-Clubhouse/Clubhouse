import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ActionDryRunReport, ActionRun, ActionView } from '../../../shared/actions';
import type { HelperRouting } from '../../../shared/helper-routing';
import type { RemoteActionsCatalog } from '../../../shared/remote-actions';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { RemoteActionsSurface } from './ActionsSurface';
import { ActionCard, statusLine } from './ActionCard';
import { formatWhen } from './ActionOutcome';

function makeAction(over: Partial<ActionView> = {}): ActionView {
  return {
    id: 'a1',
    name: 'Morning check',
    trigger: { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' },
    steps: [{ kind: 'notify', text: 'Plan the day' }],
    overlap: 'skip',
    owner: { kind: 'user' },
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    running: false,
    ...over,
  };
}

function makeRun(over: Partial<ActionRun> = {}): ActionRun {
  return {
    id: 'run-1',
    actionId: 'a1',
    trigger: { kind: 'schedule', at: 1_700_000_000_000 },
    chain: [],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_005_000,
    outcome: 'done',
    steps: [],
    ...over,
  };
}

function makeRouting(over: Partial<HelperRouting> = {}): HelperRouting {
  return {
    mode: 'auto',
    balanced: true,
    decidedAt: '2026-11-01T12:00:00.000Z',
    policyVersion: 5,
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider: 'codex-cli', model: 'gpt-5', effort: 'medium', difficulty: 'medium' },
    source: { provider: 'auto', model: 'builtin_mapping', effort: 'builtin_mapping' },
    reason: 'lower_pressure',
    fallback: 'none',
    context: { status: 'none' },
    ...over,
  };
}

function resetStores(): void {
  useAgentStore.setState({ agents: {}, activeAgentId: null, agentSettingsOpenFor: null });
  useProjectStore.setState({ projects: [], activeProjectId: null });
  useAnnexClientStore.setState({ satellites: [] });
  useGroupProjectStore.setState({ projects: [], loaded: false, loadError: null });
  useDispatcherStore.setState({ state: null } as never);
  useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: false });
}

beforeEach(() => {
  resetStores();
  window.clubhouse.actions.history = vi.fn(async () => []);
  window.clubhouse.actions.onChanged = vi.fn(() => () => {});
  window.clubhouse.actions.setEnabled = vi.fn(async (id: string, enabled: boolean) => makeAction({ id, enabled }));
  window.clubhouse.actions.runNow = vi.fn(async () => ({ runId: 'run-manual' }));
  window.clubhouse.actions.delete = vi.fn(async () => undefined);
  window.clubhouse.actions.dryRun = vi.fn(async (id: string): Promise<ActionDryRunReport> => ({
    actionId: id,
    enabled: true,
    trigger: { kind: 'schedule', wouldFire: true, detail: 'Next scheduled tick matches.' },
    steps: [{ kind: 'notify', outcome: 'done', detail: 'Would show a notification.' }],
  }));
});

afterEach(() => {
  cleanup();
  resetStores();
});

describe('statusLine', () => {
  it('describes disabled, off-reason, running, scheduled, and plain enabled states', () => {
    expect(statusLine(makeAction({ enabled: false }))).toBe('Off');
    expect(statusLine(makeAction({ enabled: false, offReason: 'Turned off: agent deleted' }))).toBe('Turned off: agent deleted');
    expect(statusLine(makeAction({ enabled: true, running: true }))).toBe('On, running now');
    expect(statusLine(makeAction({ enabled: true, running: false, nextRunAt: undefined }))).toBe('On');

    const nextRunAt = 1_700_003_600_000;
    const expected = `On, next run ${formatWhen(nextRunAt)}`;
    expect(statusLine(makeAction({ enabled: true, running: false, nextRunAt }))).toBe(expected);
  });
});

describe('ActionCard presentation and metadata', () => {
  it('shows trigger, limits, missed times, steps with prompt/text, overlap, problem banner, and non-user owner usage note', async () => {
    useAgentStore.setState({
      agents: {
        lead: { id: 'lead', name: 'Release Lead', projectId: 'p1', kind: 'durable', status: 'sleeping', color: 'teal' },
      },
    });
    useGroupProjectStore.setState({
      projects: [{ id: 'gp1', name: 'Core Team', description: '', instructions: '', createdAt: '', metadata: {} }],
      loaded: true,
    });

    const action = makeAction({
      name: 'Release check (req_abc123)',
      owner: { kind: 'group_project', groupProjectId: 'gp1' },
      trigger: { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'once' },
      steps: [
        { kind: 'wake', agentId: 'lead', prompt: 'Review open PRs' },
        { kind: 'notify', text: 'Heads up' },
      ],
      overlap: 'queue',
      maxRuns: 4,
      runsUsed: 1,
      problem: 'Agent was unavailable.',
    });

    render(<ActionCard action={action} onClose={vi.fn()} onEdit={vi.fn()} />);

    const card = screen.getByTestId('action-card');
    expect(within(card).getByText('Release check')).toBeInTheDocument();
    expect(within(card).getByText('Saved name: Release check (req_abc123)')).toBeInTheDocument();
    expect(within(card).getByTestId('action-card-status')).toHaveTextContent('On');
    expect(within(card).getByText(/Last run couldn’t finish: Agent was unavailable\./)).toBeInTheDocument();
    expect(within(card).getByText('Limits')).toBeInTheDocument();
    expect(within(card).getByText('3 of 4 runs remaining')).toBeInTheDocument();
    expect(within(card).getByText('Missed times')).toBeInTheDocument();
    expect(within(card).getByText('Run once when Clubhouse opens')).toBeInTheDocument();
    expect(within(card).getByText('Review open PRs')).toBeInTheDocument();
    expect(within(card).getByText('Heads up')).toBeInTheDocument();
    expect(within(card).getByText('Run it after the current run')).toBeInTheDocument();
    expect(within(card).getByText('Core Team (runs count toward Core Team’s usage)')).toBeInTheDocument();

    expect(await within(card).findByText('No runs yet.')).toBeInTheDocument();
  });

  it('omits Limits, Missed times, problem banner, Details, and owner usage note for a simple user event action', async () => {
    const action = makeAction({
      name: 'Simple event',
      owner: { kind: 'user' },
      trigger: { kind: 'event', event: 'app.started', source: { kind: 'app' } },
      steps: [{ kind: 'notify', text: 'Started' }],
    });

    render(<ActionCard action={action} onClose={vi.fn()} onEdit={vi.fn()} />);
    const card = screen.getByTestId('action-card');

    expect(within(card).queryByText('Limits')).toBeNull();
    expect(within(card).queryByText('Missed times')).toBeNull();
    expect(within(card).queryByText(/Last run couldn’t finish/)).toBeNull();
    expect(within(card).queryByText(/Saved name:/)).toBeNull();
    expect(within(card).getByText('You')).toBeInTheDocument();
    expect(within(card).queryByText(/runs count toward/)).toBeNull();
    await waitFor(() => expect(within(card).getByText('No runs yet.')).toBeInTheDocument());
  });
});

describe('ActionCard history, live refresh, and RunRow details', () => {
  it('shows Loading while history is pending, renders run rows with duration/chain/routing/delivery/Open agent, and refreshes on onChanged', async () => {
    useProjectStore.setState({
      projects: [{ id: 'p1', name: 'Clubhouse', path: '/tmp/p1' } as never],
      gitStatus: { p1: true },
    });
    useAgentStore.setState({
      agents: {
        lead: { id: 'lead', name: 'Release Lead', projectId: 'p1', kind: 'durable', status: 'running', color: 'teal' },
      },
    });

    let resolveFirst!: (runs: ActionRun[]) => void;
    let onChangedCb: (() => void) | undefined;
    const unsubscribe = vi.fn();
    window.clubhouse.actions.onChanged = vi.fn((cb: () => void) => {
      onChangedCb = cb;
      return unsubscribe;
    });
    window.clubhouse.actions.history = vi.fn()
      .mockImplementationOnce(() => new Promise<ActionRun[]>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce([
        makeRun({
          id: 'r-manual',
          trigger: { kind: 'manual', at: 1_700_000_010_000 },
          chain: ['a0'],
          startedAt: 1_700_000_010_000,
          endedAt: 1_700_000_010_200,
          outcome: 'failed',
          reason: 'Target asleep',
          steps: [
            { kind: 'quick', outcome: 'done', detail: 'Started helper', routing: makeRouting(), agentId: 'unknown-agent', projectId: 'p1' },
          ],
        }),
      ]);

    const { unmount } = render(<ActionCard action={makeAction()} onClose={vi.fn()} onEdit={vi.fn()} />);
    const card = screen.getByTestId('action-card');
    expect(within(card).getByText('Loading…')).toBeInTheDocument();

    await act(async () => {
      resolveFirst([
        makeRun({
          id: 'r1',
          trigger: { kind: 'event', at: 1_700_000_000_000, detail: 'Release Lead went to sleep' },
          chain: ['a0', 'a-root'],
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_004_600,
          outcome: 'done',
          steps: [
            { kind: 'message', outcome: 'done', detail: 'Queued message', delivery: 'queued', agentId: 'lead' },
          ],
        }),
        makeRun({
          id: 'r2',
          trigger: { kind: 'schedule', at: 1_700_000_000_000 },
          startedAt: 1_700_000_000_000,
          endedAt: undefined,
          outcome: 'running',
          steps: [],
        }),
        makeRun({
          id: 'r3',
          trigger: { kind: 'event', at: 1_700_000_000_000 },
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_000_000,
          outcome: 'skipped',
          steps: [],
        }),
      ]);
    });

    const rows = within(card).getAllByTestId('action-run');
    expect(rows).toHaveLength(3);

    expect(rows[0]).toHaveTextContent('Done');
    expect(rows[0]).toHaveTextContent('took 5s');
    expect(rows[0]).toHaveTextContent('Release Lead went to sleep, set off by 2 other actions');
    expect(rows[0]).toHaveTextContent('The action fired. The message was queued, not confirmed delivered.');

    const openBtn = within(rows[0]).getByRole('button', { name: 'Open Release Lead' });
    fireEvent.click(openBtn);
    expect(useProjectStore.getState().activeProjectId).toBe('p1');
    expect(useAgentStore.getState().activeAgentId).toBe('lead');
    expect(useUIStore.getState().explorerTab).toBe('agents');

    expect(rows[1]).toHaveTextContent('On schedule');
    expect(rows[1].textContent).not.toContain('took ');
    expect(rows[2]).toHaveTextContent('Triggered');
    expect(rows[2].textContent).not.toContain('took ');

    // Trigger live refresh via onChanged callback.
    await act(async () => { onChangedCb?.(); });
    await waitFor(() => expect(within(card).getAllByTestId('action-run')).toHaveLength(1));
    const refreshed = within(card).getByTestId('action-run');
    expect(refreshed).toHaveTextContent('Couldn’t run');
    expect(refreshed).toHaveTextContent('took 1s');
    expect(refreshed).toHaveTextContent('Run now, set off by another action');
    expect(refreshed).toHaveTextContent('Target asleep');
    expect(refreshed).toHaveTextContent('Auto chose codex-cli.');
    expect(within(refreshed).getByRole('button', { name: 'Open agent' })).toBeInTheDocument();

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('surfaces history read failure and clears it after a subsequent successful onChanged refresh', async () => {
    let onChangedCb: (() => void) | undefined;
    window.clubhouse.actions.onChanged = vi.fn((cb: () => void) => {
      onChangedCb = cb;
      return () => {};
    });
    window.clubhouse.actions.history = vi.fn()
      .mockRejectedValueOnce(new Error('History read failed'))
      .mockResolvedValueOnce([]);

    render(<ActionCard action={makeAction()} onClose={vi.fn()} onEdit={vi.fn()} />);
    const card = screen.getByTestId('action-card');

    expect(await within(card).findByRole('alert')).toHaveTextContent('History read failed');

    await act(async () => { onChangedCb?.(); });
    await waitFor(() => expect(within(card).queryByRole('alert')).toBeNull());
    expect(within(card).getByText('No runs yet.')).toBeInTheDocument();
  });
});

describe('ActionCard interactions: toggle, run, edit, delete, and dry run', () => {
  it('handles toggle, Run now, Edit, and Delete confirmation (cancel and confirm)', async () => {
    const onClose = vi.fn();
    const onEdit = vi.fn();
    const action = makeAction({ id: 'a9', name: 'Cleanup', enabled: true });

    render(<ActionCard action={action} onClose={onClose} onEdit={onEdit} />);
    const card = screen.getByTestId('action-card');
    await waitFor(() => expect(within(card).getByText('No runs yet.')).toBeInTheDocument());

    await act(async () => { fireEvent.click(within(card).getByRole('switch', { name: 'Action on' })); });
    expect(window.clubhouse.actions.setEnabled).toHaveBeenCalledWith('a9', false);

    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Run now' })); });
    expect(window.clubhouse.actions.runNow).toHaveBeenCalledWith('a9');

    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);

    // Delete cancel keeps card open and does not call delete.
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    expect(screen.getByText('Delete this action?')).toBeInTheDocument();
    expect(screen.getByText('“Cleanup” will stop running. Its history goes too.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(window.clubhouse.actions.delete).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Delete confirm calls api.delete and onClose.
    fireEvent.click(within(card).getByRole('button', { name: 'Delete' }));
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    expect(window.clubhouse.actions.delete).toHaveBeenCalledWith('a9');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs inline dry run, shows busy state, hides stale dry run when action changes, and displays dry run errors', async () => {
    let resolveDryRun!: (report: ActionDryRunReport) => void;
    window.clubhouse.actions.dryRun = vi.fn()
      .mockImplementationOnce(() => new Promise<ActionDryRunReport>((resolve) => { resolveDryRun = resolve; }))
      .mockRejectedValueOnce(new Error('Preview backend busy'));

    const first = makeAction({ id: 'a1', name: 'First' });
    const second = makeAction({ id: 'a2', name: 'Second' });
    const { rerender } = render(<ActionCard action={first} onClose={vi.fn()} onEdit={vi.fn()} />);
    const card = screen.getByTestId('action-card');

    const dryRunButton = within(card).getByRole('button', { name: 'Dry run' });
    fireEvent.click(dryRunButton);
    expect(dryRunButton).toBeDisabled();
    expect(within(card).getByText('Checking trigger and steps…')).toBeInTheDocument();

    await act(async () => {
      resolveDryRun({
        actionId: 'a1',
        enabled: false,
        trigger: { kind: 'schedule', wouldFire: false, detail: 'Outside window.' },
        steps: [{ kind: 'notify', outcome: 'failed', detail: 'Missing permission.' }],
      });
    });

    expect(dryRunButton).not.toBeDisabled();
    expect(within(card).getByText(/Would stay idle\. The action is off\. Outside window\./)).toBeInTheDocument();
    expect(within(card).getByText('Blocked. Missing permission.')).toBeInTheDocument();

    // Switching to another action hides the previous action's dry run report.
    rerender(<ActionCard action={second} onClose={vi.fn()} onEdit={vi.fn()} />);
    expect(within(card).queryByText('Dry run results')).toBeNull();

    // Failed dry run displays dryRunError inline.
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Dry run' })); });
    expect(within(card).getByRole('alert')).toHaveTextContent('Preview backend busy');
  });

  it('omits Dry run button and Open agent step links when rendered inside RemoteActionsSurface', async () => {
    const host = `remote-card-${crypto.randomUUID()}`;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-1', fingerprint: host, alias: 'Studio', state: 'connected', connectionGeneration: 1 }],
    } as never);
    const catalog: RemoteActionsCatalog = {
      actions: [],
      usage: [],
      context: {
        projects: [{ id: 'hp1', name: 'Host Repo' }],
        agents: [{ id: 'ha1', name: 'Host Agent', projectId: 'hp1' }],
        devices: [],
        groupProjects: [],
        orchestrators: [],
      },
    };
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => catalog);
    window.clubhouse.annexClient.actionsHistory = vi.fn(async () => [
      makeRun({
        id: 'remote-r1',
        steps: [{ kind: 'wake', outcome: 'done', detail: 'Woke Host Agent', agentId: 'ha1', projectId: 'hp1' }],
      }),
    ]);

    render(
      <RemoteActionsSurface host={host} label="Studio">
        <ActionCard action={makeAction()} onClose={vi.fn()} onEdit={vi.fn()} />
      </RemoteActionsSurface>,
    );

    const card = screen.getByTestId('action-card');
    expect(within(card).queryByRole('button', { name: 'Dry run' })).toBeNull();
    const run = await within(card).findByTestId('action-run');
    expect(run).toHaveTextContent('Woke Host Agent');
    expect(within(run).queryByRole('button', { name: /Open / })).toBeNull();
  });
});
