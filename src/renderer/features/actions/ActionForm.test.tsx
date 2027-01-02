import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ActionDryRunReport, ActionView } from '../../../shared/actions';
import type { RemoteActionsCatalog } from '../../../shared/remote-actions';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAnnexStore } from '../../stores/annexStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { USAGE_QUOTA_CACHE_KEY } from '../settings/usage-quota-cache';
import { RemoteActionsSurface } from './ActionsSurface';
import { ActionForm } from './ActionForm';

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

function resetStores(): void {
  useAgentStore.setState({ agents: {} });
  useProjectStore.setState({ projects: [] });
  useRemoteProjectStore.setState({ remoteAgents: {} });
  useAnnexStore.setState({ devices: [] });
  useAnnexClientStore.setState({ satellites: [] });
  useGroupProjectStore.setState({ projects: [], loaded: false, loadError: null });
  useOrchestratorStore.setState({ allOrchestrators: [], enabled: ['claude-code'], availability: {} });
  useDispatcherStore.setState({ state: null } as never);
  localStorage.clear();
}

async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

beforeEach(() => {
  resetStores();
  window.clubhouse.app.getOrchestratorSettings = vi.fn(async () => ({ enabled: ['claude-code'] })) as never;
  window.clubhouse.agent.getOrchestrators = vi.fn(async () => [
    { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: {} },
    { id: 'codex-cli', displayName: 'Codex CLI', shortName: 'CX', capabilities: {} },
  ]) as never;
  window.clubhouse.groupProject.list = vi.fn(async () => []);
  window.clubhouse.actions.create = vi.fn(async (input) => makeAction({ ...input, id: 'created-1', name: input.name ?? 'Created' }));
  window.clubhouse.actions.update = vi.fn(async (id, input) => makeAction({ ...input, id, name: input.name ?? 'Updated' }));
  window.clubhouse.actions.runNow = vi.fn(async () => ({ runId: 'run-1' }));
  window.clubhouse.actions.dryRunDraft = vi.fn(async (): Promise<ActionDryRunReport> => ({
    actionId: '',
    enabled: true,
    trigger: { kind: 'schedule', wouldFire: true, detail: 'Schedule matches.' },
    steps: [{ kind: 'notify', outcome: 'done', detail: 'Would notify you.' }],
  }));
});

afterEach(() => {
  cleanup();
  resetStores();
});

describe('ActionForm lifecycle, header, footer, and submission', () => {
  it('renders nothing when closed, and switches title, owner selector, Run now button, and footer usage line between new and edit modes', async () => {
    window.clubhouse.groupProject.list = vi.fn(async () => [
      { id: 'gp1', name: 'Release Squad', description: '', instructions: '', createdAt: '', metadata: {} },
    ]);

    const { rerender } = await renderSettled(<ActionForm open={false} onClose={vi.fn()} />);
    expect(screen.queryByTestId('action-form')).toBeNull();

    await act(async () => { rerender(<ActionForm open onClose={vi.fn()} />); });
    const form = screen.getByTestId('action-form');
    expect(within(form).getByText('New action')).toBeInTheDocument();
    expect(within(form).getByLabelText('Owner')).toBeInTheDocument();
    expect(within(form).queryByRole('button', { name: 'Run now' })).toBeNull();
    expect(form).toHaveTextContent('Usage counts toward you.');

    await waitFor(() => expect(within(form).getByRole('option', { name: 'Release Squad' })).toBeInTheDocument());
    await act(async () => { fireEvent.change(within(form).getByLabelText('Owner'), { target: { value: 'gp1' } }); });
    expect(form).toHaveTextContent('Usage counts toward Release Squad.');

    await act(async () => {
      rerender(<ActionForm open action={makeAction({ owner: { kind: 'dispatcher' } })} onClose={vi.fn()} />);
    });
    expect(within(form).getByText('Edit action')).toBeInTheDocument();
    expect(within(form).queryByLabelText('Owner')).toBeNull();
    expect(within(form).getByRole('button', { name: 'Run now' })).toBeInTheDocument();
    expect(form).toHaveTextContent('Usage counts toward Dispatcher.');
  });

  it('validates client-side before calling create, then saves, calls onSaved and onClose on valid input', async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    await renderSettled(<ActionForm open onClose={onClose} onSaved={onSaved} />);
    const form = screen.getByTestId('action-form');

    // Default draft starts with an empty wake step that requires an agent.
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });
    expect(within(form).getByRole('alert')).toHaveTextContent('Step 1 needs an agent.');
    expect(window.clubhouse.actions.create).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(within(form).getByLabelText('Step 1 type'), { target: { value: 'notify' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Notice text'), { target: { value: 'Standup time' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('If it’s still running when it’s set off again'), { target: { value: 'queue' } }); });
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });

    await waitFor(() => expect(window.clubhouse.actions.create).toHaveBeenCalledWith(expect.objectContaining({
      trigger: { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' },
      steps: [{ kind: 'notify', text: 'Standup time' }],
      overlap: 'queue',
    })));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 'created-1' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('runs a saved action via Run now and displays confirmation note, clearing transient state on reopen', async () => {
    const action = makeAction();
    const { rerender } = await renderSettled(<ActionForm open action={action} onClose={vi.fn()} />);
    const form = screen.getByTestId('action-form');

    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Run now' })); });
    expect(window.clubhouse.actions.runNow).toHaveBeenCalledWith('a1');
    expect(within(form).getByText('Started a run of the saved action. Its result shows on its card.')).toBeInTheDocument();

    // Closing and reopening clears the runNote and resets unsaved edits.
    await act(async () => { fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Unsaved name' } }); });
    await act(async () => { rerender(<ActionForm open={false} action={action} onClose={vi.fn()} />); });
    await act(async () => { rerender(<ActionForm open action={action} onClose={vi.fn()} />); });
    const reopened = screen.getByTestId('action-form');
    expect(within(reopened).getByLabelText('Name')).toHaveValue('Morning check');
    expect(within(reopened).queryByText(/Started a run/)).toBeNull();
  });

  it('invalidates an inline draft dry run as soon as the draft or owner changes and surfaces dry run errors', async () => {
    window.clubhouse.groupProject.list = vi.fn(async () => [
      { id: 'gp1', name: 'Release Squad', description: '', instructions: '', createdAt: '', metadata: {} },
    ]);
    await renderSettled(
      <ActionForm
        open
        onClose={vi.fn()}
        initial={{ steps: [{ kind: 'notify', text: 'Ping' }] }}
      />,
    );
    const form = screen.getByTestId('action-form');

    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Dry run' })); });
    expect(within(form).getByText('Would notify you.')).toBeInTheDocument();

    // Changing the draft clears the stale preview result.
    await act(async () => { fireEvent.change(within(form).getByLabelText('Notice text'), { target: { value: 'Updated ping' } }); });
    expect(within(form).queryByText('Would notify you.')).toBeNull();

    // Preview again, then changing Owner clears it too.
    await waitFor(() => expect(within(form).getByRole('option', { name: 'Release Squad' })).toBeInTheDocument());
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Dry run' })); });
    expect(within(form).getByText('Would notify you.')).toBeInTheDocument();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Owner'), { target: { value: 'gp1' } }); });
    expect(within(form).queryByText('Would notify you.')).toBeNull();

    // Failed dryRunDraft displays an inline alert.
    window.clubhouse.actions.dryRunDraft = vi.fn(async () => { throw new Error('Dry run offline'); });
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Dry run' })); });
    expect(within(form).getByRole('alert')).toHaveTextContent('Dry run offline');
  });
});

describe('ActionForm triggers: schedule, once, quota, and events', () => {
  it('supports weekly, hourly (clamped 0-59), and custom cron presets with schedule words and parse errors', async () => {
    await renderSettled(
      <ActionForm open onClose={vi.fn()} initial={{ steps: [{ kind: 'notify', text: 'Check' }] }} />,
    );
    const form = screen.getByTestId('action-form');

    expect(within(form).getByTestId('action-form-schedule-words')).toHaveTextContent(/Weekdays at 9:00 AM/);
    expect(within(form).getByTestId('action-form-schedule-words')).toHaveTextContent(/Next runs:/);

    await act(async () => { fireEvent.change(within(form).getByLabelText('Repeats'), { target: { value: 'weekly' } }); });
    expect(within(form).getByLabelText('Day')).toBeInTheDocument();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Day'), { target: { value: '5' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Time'), { target: { value: '14:30' } }); });
    expect(within(form).getByTestId('action-form-schedule-words')).toHaveTextContent(/Fridays at 2:30 PM/);

    await act(async () => { fireEvent.change(within(form).getByLabelText('Repeats'), { target: { value: 'hourly' } }); });
    expect(within(form).queryByLabelText('Time')).toBeNull();
    const minuteInput = within(form).getByLabelText('Minutes past the hour');
    await act(async () => { fireEvent.change(minuteInput, { target: { value: '75' } }); });
    expect(minuteInput).toHaveValue(59);

    await act(async () => { fireEvent.change(within(form).getByLabelText('Repeats'), { target: { value: 'cron' } }); });
    expect(within(form).getByLabelText('Schedule line')).toHaveValue('59 * * * *');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Schedule line'), { target: { value: '99 * * * *' } }); });
    expect(within(form).getByTestId('action-form-schedule-words').textContent).toMatch(/minute/i);
  });

  it('loads cached quota buckets from localStorage, resets window on provider change, and saves quota triggers', async () => {
    localStorage.setItem(USAGE_QUOTA_CACHE_KEY, JSON.stringify({
      'claude-code': {
        asOf: '2026-11-01T12:00:00.000Z',
        latest: '2026-11-01T12:00:00.000Z',
        bars: [
          {
            key: 'model:opus',
            label: 'Opus',
            group: 'Claude',
            limitName: 'Weekly',
            windowMs: 604_800_000,
            usedPercent: 40,
            resetsAt: null,
            asOf: '2026-11-01T12:00:00.000Z',
          },
        ],
      },
    }));

    await renderSettled(
      <ActionForm open onClose={vi.fn()} initial={{ steps: [{ kind: 'notify', text: 'Watch quota' }] }} />,
    );
    const form = screen.getByTestId('action-form');

    await act(async () => { fireEvent.change(within(form).getByLabelText('Runs'), { target: { value: 'quota' } }); });
    expect(within(form).getByRole('option', { name: 'Claude · Opus' })).toHaveValue('model:opus');

    await act(async () => { fireEvent.change(within(form).getByLabelText('Bucket or window'), { target: { value: 'model:opus' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Quota threshold (%)'), { target: { value: '85' } }); });
    await act(async () => { fireEvent.click(within(form).getByRole('switch', { name: 'When limit is reached' })); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Re-arm at or below (%)'), { target: { value: '70' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Trigger cooldown (minutes)'), { target: { value: '120' } }); });

    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });
    await waitFor(() => expect(window.clubhouse.actions.create).toHaveBeenCalledWith(expect.objectContaining({
      trigger: {
        kind: 'quota',
        provider: 'claude-code',
        windowKey: 'model:opus',
        thresholdPercent: 85,
        onLimitReached: true,
        rearmPercent: 70,
        cooldownMinutes: 120,
      },
    })));
  });

  it('switches event source pickers across agent (with Other group), git, project, app, idle, and device events', async () => {
    const loadDevices = vi.spyOn(useAnnexStore.getState(), 'loadDevices').mockResolvedValue();
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'Web App', path: '/tmp/web' } as never] });
    useAgentStore.setState({
      agents: {
        a1: { id: 'a1', name: 'Lead', projectId: 'p1', kind: 'durable', status: 'running', color: 'teal' },
        orphan: { id: 'orphan', name: 'Orphan', projectId: 'missing-project', kind: 'durable', status: 'sleeping', color: 'gray' },
      },
    });
    useAnnexStore.setState({
      devices: [
        { fingerprint: 'AA:BB', alias: 'Studio Mac', role: 'member', kind: 'desktop', state: 'connected' },
        { fingerprint: 'CC:DD', alias: '', role: 'member', kind: 'phone', state: 'connected' },
      ] as never,
    });

    try {
      await renderSettled(
        <ActionForm
          open
          onClose={vi.fn()}
          initial={{
            trigger: { kind: 'event', event: 'device.online', source: { kind: 'device', deviceId: 'ff:ee' }, delaySeconds: 60 },
            steps: [{ kind: 'notify', text: 'Ping' }],
          }}
        />,
      );
      const form = screen.getByTestId('action-form');
      await waitFor(() => expect(loadDevices).toHaveBeenCalled());

      // Preserves previously selected device when not in the current list, and lists Unnamed device.
      expect(within(form).getByRole('option', { name: 'Previously selected device' })).toHaveValue('device:ff:ee');
      expect(within(form).getByRole('option', { name: 'Studio Mac' })).toHaveValue('device:aa:bb');
      expect(within(form).getByRole('option', { name: 'Unnamed device' })).toHaveValue('device:cc:dd');

      // Filtering device kind to computer excludes phone.
      await act(async () => { fireEvent.change(within(form).getByLabelText('Device kind'), { target: { value: 'computer' } }); });
      expect(within(form).queryByRole('option', { name: 'Unnamed device' })).toBeNull();
      expect(within(form).getByRole('option', { name: 'Studio Mac' })).toBeInTheDocument();

      // Switch to git.commit -> shows Repository and Branch (optional), plus Other optgroup for orphan agent.
      await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'git.commit' } }); });
      expect(within(form).getByLabelText('Repository')).toBeInTheDocument();
      expect(within(form).getByLabelText('Branch (optional)')).toBeInTheDocument();
      expect(within(form).getByRole('option', { name: 'Orphan' })).toHaveValue('agent:orphan');

      // Switch to project.added -> shows Project select with Any project.
      await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'project.added' } }); });
      expect(within(form).getByLabelText('Project')).toBeInTheDocument();
      expect(within(form).getByRole('option', { name: 'Any project' })).toHaveValue('');

      // Switch to app.started -> hides source select completely.
      await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'app.started' } }); });
      expect(within(form).queryByLabelText('Project')).toBeNull();
      expect(within(form).queryByLabelText('Repository')).toBeNull();
      expect(within(form).queryByLabelText('Agent')).toBeNull();

      // Switch to agent.idle -> locks Timing to delay and uses Idle for label.
      await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'agent.idle' } }); });
      expect(within(form).getByLabelText('Timing')).toBeDisabled();
      expect(within(form).getByLabelText('Timing')).toHaveValue('delay');
      expect(within(form).getByLabelText('Idle for')).toBeInTheDocument();
    } finally {
      loadDevices.mockRestore();
    }
  });
});

describe('ActionForm step editors', () => {
  it('adds steps up to MAX_ACTION_STEPS (3), hides Add a step at the cap, and removes steps cleanly', async () => {
    await renderSettled(
      <ActionForm open onClose={vi.fn()} initial={{ steps: [{ kind: 'notify', text: 'First' }] }} />,
    );
    const form = screen.getByTestId('action-form');
    expect(within(form).queryByRole('button', { name: /Remove step/ })).toBeNull();

    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Add a step' })); });
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Add a step' })); });
    expect(within(form).getByTestId('action-step-0')).toBeInTheDocument();
    expect(within(form).getByTestId('action-step-1')).toBeInTheDocument();
    expect(within(form).getByTestId('action-step-2')).toBeInTheDocument();
    expect(within(form).queryByRole('button', { name: 'Add a step' })).toBeNull();

    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Remove step 2' })); });
    expect(within(form).queryByTestId('action-step-2')).toBeNull();
    expect(within(form).getByRole('button', { name: 'Add a step' })).toBeInTheDocument();
  });

  it('edits helper_auto_rule steps across expire_provider, expire_rule, and shift_priority operations', async () => {
    await renderSettled(
      <ActionForm open onClose={vi.fn()} initial={{ steps: [{ kind: 'notify', text: 'Start' }] }} />,
    );
    const form = screen.getByTestId('action-form');

    await act(async () => { fireEvent.change(within(form).getByLabelText('Step 1 type'), { target: { value: 'helper_auto_rule' } }); });
    expect(within(form).getByLabelText('Helper Auto provider')).toBeInTheDocument();
    expect(within(form).queryByLabelText('Rule ID')).toBeNull();
    expect(within(form).queryByLabelText('Priority')).toBeNull();

    await act(async () => { fireEvent.change(within(form).getByLabelText('Helper Auto operation'), { target: { value: 'expire_rule' } }); });
    expect(within(form).queryByLabelText('Helper Auto provider')).toBeNull();
    expect(within(form).getByLabelText('Rule ID')).toBeInTheDocument();

    await act(async () => { fireEvent.change(within(form).getByLabelText('Helper Auto operation'), { target: { value: 'shift_priority' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Helper Auto provider'), { target: { value: 'claude-code' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Rule ID'), { target: { value: 'rule_1' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Priority'), { target: { value: '25' } }); });

    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });
    await waitFor(() => expect(window.clubhouse.actions.create).toHaveBeenCalledWith(expect.objectContaining({
      steps: [{ kind: 'helper_auto_rule', operation: 'shift_priority', provider: 'claude-code', ruleId: 'rule_1', priority: 25 }],
    })));
  });

  it('edits failover_provider steps: filters local durable chat agents, manages fallback list, and resets lossy opt-in on target/provider changes', async () => {
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'Repo', path: '/tmp/repo' } as never] });
    useAgentStore.setState({
      agents: {
        lead: { id: 'lead', name: 'Lead', projectId: 'p1', kind: 'durable', status: 'running', color: 'teal' },
        helper: { id: 'helper', name: 'Sub Helper', projectId: 'p1', kind: 'durable', status: 'running', color: 'gray', parentAgentId: 'lead' },
        quick: { id: 'quick', name: 'Quick One', projectId: 'p1', kind: 'quick', status: 'running', color: 'gray' },
      },
    });

    await renderSettled(
      <ActionForm open onClose={vi.fn()} initial={{ steps: [{ kind: 'notify', text: 'Start' }] }} />,
    );
    const form = screen.getByTestId('action-form');
    const step = within(form).getByTestId('action-step-0');

    await act(async () => { fireEvent.change(within(step).getByLabelText('Step 1 type'), { target: { value: 'failover_provider' } }); });
    const lossySwitch = () => within(step).getByRole('switch', { name: 'Allow lossy summary handoff' });

    // Opt in, then change Dispatcher role -> resets opt-in to false.
    await act(async () => { fireEvent.click(lossySwitch()); });
    expect(lossySwitch()).toHaveAttribute('aria-checked', 'true');
    await act(async () => { fireEvent.change(within(step).getByLabelText('Dispatcher role'), { target: { value: 'chat' } }); });
    expect(lossySwitch()).toHaveAttribute('aria-checked', 'false');

    // Switch target to local durable chat agent -> only Lead is offered (excludes helper and quick).
    await act(async () => { fireEvent.change(within(step).getByLabelText('Failover target'), { target: { value: 'agent' } }); });
    expect(within(step).getByRole('option', { name: 'Lead' })).toBeInTheDocument();
    expect(within(step).queryByRole('option', { name: 'Sub Helper' })).toBeNull();
    expect(within(step).queryByRole('option', { name: 'Quick One' })).toBeNull();
    await act(async () => { fireEvent.change(within(step).getByLabelText('Local durable chat agent'), { target: { value: 'lead' } }); });

    // Add a second fallback provider, select distinct providers, verify duplicate option disabled, then remove one.
    await act(async () => { fireEvent.change(within(step).getByLabelText('Fallback provider 1'), { target: { value: 'codex-cli' } }); });
    await act(async () => { fireEvent.click(within(step).getByRole('button', { name: 'Add fallback provider' })); });
    const secondSelect = within(step).getByLabelText('Fallback provider 2');
    expect(within(secondSelect).getByRole('option', { name: 'Codex' })).toBeDisabled();
    await act(async () => { fireEvent.change(secondSelect, { target: { value: 'claude-code' } }); });
    await act(async () => { fireEvent.click(within(step).getByRole('button', { name: 'Remove fallback provider 2' })); });
    expect(within(step).queryByLabelText('Fallback provider 2')).toBeNull();

    await act(async () => { fireEvent.change(within(step).getByLabelText('Minimum fallback quota headroom (%)'), { target: { value: '20' } }); });
    await act(async () => { fireEvent.change(within(step).getByLabelText('Failover cooldown (minutes)'), { target: { value: '45' } }); });
    await act(async () => { fireEvent.click(lossySwitch()); });
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });

    await waitFor(() => expect(window.clubhouse.actions.create).toHaveBeenCalledWith(expect.objectContaining({
      steps: [{
        kind: 'failover_provider',
        target: { kind: 'agent', agentId: 'lead' },
        fallbackProviders: ['codex-cli'],
        allowLossyHandoff: true,
        minTargetHeadroomPercent: 20,
        cooldownMinutes: 45,
      }],
    })));
  });

  it('hides local busy-delivery options when targeting a remote agent and resets worktree selection on quick step project change', async () => {
    const machine = 'aa:'.repeat(15) + 'aa';
    const remoteId = `remote||${machine}||worker`;
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'Alpha', path: '/tmp/a' } as never,
        { id: 'p2', name: 'Beta', path: '/tmp/b' } as never,
      ],
    });
    useAgentStore.setState({
      agents: {
        local1: { id: 'local1', name: 'Local One', projectId: 'p1', kind: 'durable', status: 'running', color: 'teal', worktreePath: '/tmp/wt1' },
      },
    });
    useAnnexStore.setState({
      devices: [{ fingerprint: machine, alias: 'Studio', role: 'member', kind: 'desktop', state: 'connected' }] as never,
    });
    useRemoteProjectStore.setState({
      remoteAgents: { [remoteId]: { id: remoteId, name: 'Worker', kind: 'durable', projectId: `remote||${machine}||rp1` } } as never,
    });

    await renderSettled(
      <ActionForm
        open
        onClose={vi.fn()}
        action={makeAction({
          owner: { kind: 'agent', agentId: 'local1' },
          steps: [{ kind: 'message', agentId: 'local1', text: 'Hi', delivery: 'steer', latestOnly: true, maxWaitMinutes: 5 }],
        })}
      />,
    );
    const step = screen.getByTestId('action-step-0');
    expect(within(step).getByLabelText('When the agent is busy')).toHaveValue('steer');

    // Selecting the remote target hides local busy-delivery fields and shows Annex durable queue help.
    await act(async () => { fireEvent.change(within(step).getByLabelText('Agent'), { target: { value: `worker@${machine}` } }); });
    expect(within(step).queryByLabelText('When the agent is busy')).toBeNull();
    expect(within(step).getByText(/Annex queues this durably/)).toBeInTheDocument();

    // Switching to quick step populates worktree options for p1, and resets worktreeAgentId when changing to p2.
    await act(async () => { fireEvent.change(within(step).getByLabelText('Step 1 type'), { target: { value: 'quick' } }); });
    await act(async () => { fireEvent.change(within(step).getByLabelText('Project'), { target: { value: 'p1' } }); });
    await act(async () => { fireEvent.change(within(step).getByLabelText('Where it runs'), { target: { value: 'local1' } }); });
    expect(within(step).getByLabelText('Where it runs')).toHaveValue('local1');

    await act(async () => { fireEvent.change(within(step).getByLabelText('Project'), { target: { value: 'p2' } }); });
    expect(within(step).getByLabelText('Where it runs')).toHaveValue('');
  });
});

describe('ActionForm inside RemoteActionsSurface', () => {
  it('handles retired draft review errors, missing action on host, and Keep draft retired without mutating', async () => {
    const host = `form-host-${crypto.randomUUID()}`;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-1', fingerprint: host, alias: 'Remote Mac', state: 'connected', connectionGeneration: 1 }],
    } as never);

    const existingAction = {
      ...makeAction({ id: 'remote-1', name: 'Host Job' }),
      revision: 'a'.repeat(64),
    };
    const initialCatalog: RemoteActionsCatalog = {
      actions: [existingAction],
      usage: [],
      context: { projects: [], agents: [], devices: [], groupProjects: [], orchestrators: [] },
    };

    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => initialCatalog);
    window.clubhouse.annexClient.actionsAdmission = vi.fn(async () => ({ operation: crypto.randomUUID(), admission: 'tok' }));
    window.clubhouse.annexClient.actionsSubmit = vi.fn();

    await renderSettled(
      <RemoteActionsSurface host={host} label="Remote Mac">
        <ActionForm open action={existingAction} onClose={vi.fn()} />
      </RemoteActionsSurface>,
    );

    const form = screen.getByTestId('action-form');
    // Retire the host connection generation while the form is open.
    await act(async () => {
      useAnnexClientStore.setState((state) => ({
        satellites: state.satellites.map((s) => (s.fingerprint === host ? { ...s, connectionGeneration: 2 } : s)),
      }));
    });

    expect(within(form).getByText(/Retired draft kept/)).toBeInTheDocument();

    // Both Save and Run now refuse to run on the retired connection.
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Run now' })); });
    expect(within(form).getByText(/Review current host state before running it/)).toBeInTheDocument();
    expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();

    // Failed review shows inline error.
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => { throw new Error('Host unreachable'); });
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Review current host state' })); });
    expect(within(form).getByText('Host unreachable')).toBeInTheDocument();

    // Review where the original action is gone disables adopting the review, and Keep draft retired closes review dialog.
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => ({
      ...initialCatalog,
      actions: [],
    }));
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Review current host state' })); });
    const reviewDialog = await within(form).findByRole('dialog', { name: 'Review current host for saved draft' });
    expect(reviewDialog).toHaveTextContent('The original Action is no longer on this host.');
    expect(within(reviewDialog).getByRole('button', { name: 'Use this host review for the kept draft' })).toBeDisabled();

    fireEvent.click(within(reviewDialog).getByRole('button', { name: 'Keep draft retired' }));
    expect(within(form).queryByRole('dialog', { name: 'Review current host for saved draft' })).toBeNull();
    expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
  });
});
