import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import type { ActionView } from '../../../shared/actions';
import { ActionsSettingsView, filterActions } from './ActionsSettingsView';
import { ActionOwnerUsage } from './ActionOwnerUsage';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { ActionForm } from './ActionForm';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAgentStore } from '../../stores/agentStore';
import { useAnnexStore } from '../../stores/annexStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useGroupProjectStore } from '../../stores/groupProjectStore';

function action(over: Partial<ActionView>): ActionView {
  return {
    id: 'a1', name: 'Morning plan', trigger: { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' },
    steps: [{ kind: 'notify', text: 'Plan the day' }], overlap: 'skip', owner: { kind: 'user' }, enabled: true,
    createdAt: 1, updatedAt: 1, running: false, ...over,
  };
}

let list: ActionView[];
beforeEach(() => {
  list = [];
  useAnnexClientStore.setState({ satellites: [] });
  window.clubhouse.actions.list = vi.fn(async () => list);
  window.clubhouse.actions.setEnabled = vi.fn(async (id: string, enabled: boolean) => ({ ...list.find((a) => a.id === id)!, enabled }));
  window.clubhouse.actions.history = vi.fn(async () => []);
  window.clubhouse.actions.usage = vi.fn(async () => []);
});

describe('Settings > Actions', () => {
  it('shows an inline quota dry run without running or creating an action', async () => {
    list = [action({ name: 'Quota guard', trigger: { kind: 'quota', provider: 'claude-code', windowKey: 'weekly', thresholdPercent: 90 },
      steps: [{ kind: 'notify_dispatcher', text: 'Check quota' }] })];
    window.clubhouse.actions.dryRun = vi.fn<typeof window.clubhouse.actions.dryRun>(async () => ({
      actionId: 'a1', enabled: true, trigger: { kind: 'quota', wouldFire: true, detail: 'Weekly quota is 94% used.' },
      steps: [{ kind: 'notify_dispatcher', outcome: 'done', detail: 'Would notify the Dispatcher.' }],
    }));
    window.clubhouse.actions.runNow = vi.fn();
    await renderSettled(<ActionsSettingsView />);
    await act(async () => { fireEvent.click(await screen.findByText('Quota guard')); });
    const card = screen.getByTestId('action-card');
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Dry run' })); });
    expect(within(card).getByText(/Would trigger.*94% used/)).toBeTruthy();
    expect(within(card).getByText('Would notify the Dispatcher.')).toBeTruthy();
    expect(window.clubhouse.actions.dryRun).toHaveBeenCalledWith('a1');
    expect(window.clubhouse.actions.runNow).not.toHaveBeenCalled();
  });

  it('previews an unsaved quota failover only after explicit opt-in', async () => {
    window.clubhouse.actions.dryRunDraft = vi.fn<typeof window.clubhouse.actions.dryRunDraft>(async () => ({
      actionId: '', enabled: true, trigger: { kind: 'quota', wouldFire: false, detail: 'No fresh cached quota.' },
      steps: [{ kind: 'failover_provider', outcome: 'done', detail: 'Would move the Dispatcher to Codex CLI.' }],
    }));
    window.clubhouse.actions.create = vi.fn();
    await renderSettled(<ActionForm open onClose={vi.fn()} />);
    const form = within(screen.getByTestId('action-form'));
    const changeField = (label: string, value: string) => act(async () => {
      fireEvent.change(form.getByLabelText(label), { target: { value } });
    });
    await changeField('Runs', 'quota');
    await changeField('Quota provider', 'antigravity-cli');
    await changeField('Bucket or window', '');
    await changeField('Exact window key', 'bucket:Gemini Models|weekly|Weekly limit');
    await changeField('Step 1 type', 'failover_provider');
    await changeField('Fallback provider 1', 'codex-cli');
    const optIn = form.getByRole('switch', { name: 'Allow lossy summary handoff' });
    expect(optIn).toHaveAttribute('aria-checked', 'false');
    await act(async () => { fireEvent.click(form.getByRole('button', { name: 'Dry run' })); });
    expect(window.clubhouse.actions.dryRunDraft).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(optIn); });
    await act(async () => { fireEvent.click(form.getByRole('button', { name: 'Dry run' })); });
    expect(window.clubhouse.actions.dryRunDraft).toHaveBeenCalledWith(expect.objectContaining({
      trigger: { kind: 'quota', provider: 'antigravity-cli', windowKey: 'bucket:Gemini Models|weekly|Weekly limit', thresholdPercent: 90 },
      steps: [{ kind: 'failover_provider', target: { kind: 'dispatcher', role: 'both' }, fallbackProviders: ['codex-cli'], allowLossyHandoff: true }],
    }), undefined, undefined);
    expect(form.getByText('Would move the Dispatcher to Codex CLI.')).toBeTruthy();
    expect(window.clubhouse.actions.create).not.toHaveBeenCalled();
  });

  it('creates a group-owned Action from a board event', async () => {
    const load = vi.spyOn(useGroupProjectStore.getState(), 'loadProjects').mockResolvedValue();
    await act(async () => { useGroupProjectStore.setState({ projects: [{ id: 'gp1', name: 'Release', description: '', instructions: '', createdAt: '', metadata: {} }], loaded: true }); });
    window.clubhouse.actions.create = vi.fn(async (input) => action(input));
    try {
      await renderSettled(<ActionForm open onClose={vi.fn()} />);
      const form = screen.getByTestId('action-form');
      await act(async () => { fireEvent.change(within(form).getByLabelText('Owner'), { target: { value: 'gp1' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('Runs'), { target: { value: 'event' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'group_project.message_posted' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('Group project'), { target: { value: 'group_project:gp1' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('Topic (optional)'), { target: { value: 'updates' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('Step 1 type'), { target: { value: 'group_post' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('Topic'), { target: { value: 'summary' } }); });
      await act(async () => { fireEvent.change(within(form).getByLabelText('Message'), { target: { value: 'Received' } }); });
      await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })); });
      await waitFor(() => expect(window.clubhouse.actions.create).toHaveBeenCalledWith(expect.objectContaining({
        trigger: { kind: 'event', event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId: 'gp1', topic: 'updates' } },
        steps: [{ kind: 'group_post', topic: 'summary', text: 'Received' }],
      }), 'gp1'));
    } finally { load.mockRestore(); await act(async () => { useGroupProjectStore.setState({ projects: [], loaded: false }); }); }
  });
  it('shows network group Actions as read-only on their host', async () => {
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'remote', alias: 'Studio', snapshot: { groupProjectActions: [{ id: 'a', name: 'Daily board', groupProjectId: 'gp1', groupProjectName: 'Release', enabled: true, description: 'Every day at 9:00 AM → Post to general' }] } }] } as never); });
    await renderSettled(<ActionsSettingsView />);
    const section = await screen.findByRole('region', { name: 'Actions on other computers' });
    expect(section).toHaveTextContent('Daily board');
    expect(section).toHaveTextContent('Release');
    expect(section).toHaveTextContent('Runs on Studio');
    expect(section).toHaveTextContent('Every day at 9:00 AM');
    expect(within(section).queryByRole('button')).toBeNull();
  });
  it('offers device and kind filters and starts newly selected device events with a two-minute recheck', async () => {
    const loadDevices = vi.spyOn(useAnnexStore.getState(), 'loadDevices').mockResolvedValue();
    window.clubhouse.actions.create = vi.fn(async (input) => action(input));
    await renderSettled(<ActionForm open onClose={vi.fn()} />);
    const form = screen.getByTestId('action-form');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Runs'), { target: { value: 'event' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'device.online' } }); });
    expect(within(form).getByLabelText('Device')).toBeTruthy();
    expect(within(form).getByLabelText('Device kind')).toHaveValue('');
    expect(within(form).getByLabelText('Timing')).toHaveValue('delay');
    expect(within(form).getByLabelText('Wait unit')).toHaveValue('seconds');
    expect(within(form).getByLabelText('Wait first')).toHaveValue(120);
    expect(within(form).getByText(/This computer's view only/)).toBeTruthy();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Wait first'), { target: { value: '180' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Device kind'), { target: { value: 'phone' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'device.offline' } }); });
    expect(within(form).getByLabelText('Wait first')).toHaveValue(180);
    expect(within(form).getByLabelText('Device kind')).toHaveValue('phone');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Wait first'), { target: { value: '120' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Step 1 type'), { target: { value: 'notify' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Notice text'), { target: { value: 'Check the device' } }); });
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })); });
    await waitFor(() => expect(window.clubhouse.actions.create).toHaveBeenCalledWith(expect.objectContaining({
      trigger: { kind: 'event', event: 'device.offline', source: { kind: 'device', deviceKind: 'phone' }, delaySeconds: 120 },
    })));
    await waitFor(() => expect(loadDevices).toHaveBeenCalled());
    loadDevices.mockRestore();
  });

  it('keeps an older quick step on the project provider until Auto is explicitly selected', async () => {
    await renderSettled(<ActionForm open action={action({ steps: [{ kind: 'quick', projectId: 'p1', prompt: 'Review changes' }] })} onClose={vi.fn()} onSaved={vi.fn()} />);
    const form = screen.getByTestId('action-form');
    expect(within(form).getByLabelText('Task')).toHaveValue('Review changes');
    expect((within(form).getByLabelText('Provider') as HTMLSelectElement).value).toBe('');
    expect(within(form).queryByLabelText('Difficulty')).toBeNull();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Provider'), { target: { value: 'auto' } }); });
    expect((within(form).getByLabelText('Difficulty') as HTMLSelectElement).value).toBe('medium');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Difficulty'), { target: { value: 'hard' } }); });
    expect((within(form).getByLabelText('Difficulty') as HTMLSelectElement).value).toBe('hard');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Provider'), { target: { value: '' } }); });
    expect(within(form).queryByLabelText('Difficulty')).toBeNull();
  });

  it('shows a plain owner list with recent runs, failures and links to saved Actions', async () => {
    list = [action({})];
    window.clubhouse.actions.usage = vi.fn(async () => [
      { owner: { kind: 'user' }, actions: [{ id: 'a1', name: 'Morning plan' }], runs24h: 2, runs7d: 3, failures24h: 1, failures7d: 1 },
      { owner: { kind: 'dispatcher' }, actions: [], runs24h: 1, runs7d: 4, failures24h: 0, failures7d: 2 },
    ]);
    const { rerender } = await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByRole('tab', { name: 'By owner' }));
    const usage = await screen.findByTestId('actions-owner-usage');
    expect(await within(usage).findByText('You')).toBeTruthy();
    expect(within(usage).getByText('Last 24 hours: 2 recent runs, 1 failure.')).toBeTruthy();
    expect(within(usage).getByText('Last 7 days: 3 recent runs, 1 failure.')).toBeTruthy();
    expect(within(usage).getByText(/last 7 days is not a full total/)).toBeTruthy();
    expect(within(usage).getAllByTestId('actions-owner')).toHaveLength(2);
    await act(async () => { rerender(<ActionsSettingsView />); });
    expect(window.clubhouse.actions.usage).toHaveBeenCalledTimes(1);
    expect(window.clubhouse.actions.history).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(usage).getByRole('button', { name: 'Morning plan' })); });
    expect(await screen.findByTestId('action-card')).toBeTruthy();
  });

  it('keeps owner usage available after all saved Actions are gone and reports load failures', async () => {
    window.clubhouse.actions.usage = vi.fn(async () => { throw new Error('History unavailable'); });
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByRole('tab', { name: 'By owner' }));
    expect((await screen.findByRole('alert')).textContent).toContain('History unavailable');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('offers quick agents as trigger sources without offering them as durable step targets', async () => {
    const previous = useAgentStore.getState().agents;
    await act(async () => { useAgentStore.setState({ agents: { ...previous, quick: { id: 'quick', name: 'Quick review', projectId: 'p1', kind: 'quick', status: 'running', color: 'gray' } } }); });
    try {
      await renderSettled(<ActionForm open onClose={vi.fn()} initial={{
        trigger: { kind: 'event', event: 'agent.quick_finished', source: { kind: 'agent', agentId: 'quick' } },
        steps: [{ kind: 'wake', agentId: '' }],
      }} />);
      expect(screen.getByRole('option', { name: 'Quick review' })).toHaveValue('agent:quick');
      expect(within(screen.getByTestId('action-step-0')).queryByRole('option', { name: 'Quick review' })).toBeNull();
    } finally {
      await act(async () => { useAgentStore.setState({ agents: previous }); });
    }
  });
  it('offers any readable agent for turns and quick finishes with bounded grouping', async () => {
    list = [action({
      trigger: { kind: 'event', event: 'agent.turn_ended', source: { kind: 'any' }, coalesceSeconds: 15 },
    })];
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByText('Morning plan'));
    const card = await screen.findByTestId('action-card');
    expect(within(card).getByText(/any readable agent finishes a turn, grouped for 15 seconds from the first turn/)).toBeTruthy();
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Edit' })); });
    const form = await screen.findByTestId('action-form');
    const group = within(form).getByLabelText('Group turns for (seconds)') as HTMLInputElement;
    expect([group.min, group.max, group.value]).toEqual(['10', '600', '15']);
    expect(within(form).getByText(/allowed by default for the Dispatcher and can be turned off/)).toBeTruthy();
    expect(within(form).queryByLabelText('Wait first')).toBeNull();
    expect(within(form).getByLabelText('Timing')).toBeDisabled();
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'agent.turn_failed' } }); });
    expect(within(form).getByRole('option', { name: 'Any readable agent' })).toBeTruthy();
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'agent.quick_finished' } }); });
    expect(within(form).getByRole('option', { name: 'Any readable agent' })).toBeTruthy();
    expect(within(form).getByLabelText('Group finishes for (seconds)')).toHaveValue(15);
    expect(within(form).getByText(/Includes durable and quick agents/)).toBeTruthy();
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'agent.slept' } }); });
    expect(within(form).queryByRole('option', { name: 'Any readable agent' })).toBeNull();
    expect(within(form).queryByLabelText('Group turns for (seconds)')).toBeNull();
    expect(within(form).getByLabelText('Group events for (seconds)')).toBeTruthy();
    expect(within(form).getByLabelText('Timing')).not.toBeDisabled();
  });

  it('saves one timing mode with seconds, a throttle and per-message delivery settings', async () => {
    const saved = action({
      trigger: { kind: 'event', event: 'app.started', source: { kind: 'app' } },
      steps: [{ kind: 'message', agentId: 'pm', text: 'Check' }],
    });
    window.clubhouse.actions.update = vi.fn(async () => saved);
    await renderSettled(<ActionForm open action={saved} onClose={vi.fn()} />);
    const form = screen.getByTestId('action-form');
    expect((within(form).getByLabelText('When the agent is busy') as HTMLSelectElement).value).toBe('queue');
    expect(within(form).getByLabelText('Keep only the latest queued message')).not.toBeChecked();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Timing'), { target: { value: 'coalesce' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Group events for (seconds)'), { target: { value: '15' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Timing'), { target: { value: 'delay' } }); });
    expect(within(form).queryByLabelText('Group events for (seconds)')).toBeNull();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Wait first'), { target: { value: '30' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Wait unit'), { target: { value: 'seconds' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Throttle maximum runs (optional)'), { target: { value: '2' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Throttle window (minutes)'), { target: { value: '5' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('When the agent is busy'), { target: { value: 'steer' } }); });
    await act(async () => { fireEvent.click(within(form).getByLabelText('Keep only the latest queued message')); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('Maximum queue wait (minutes, optional)'), { target: { value: '3' } }); });
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Save' })); });
    await waitFor(() => expect(window.clubhouse.actions.update).toHaveBeenCalledWith(saved.id, {
      name: 'Morning plan', overlap: 'skip',
      trigger: { kind: 'event', event: 'app.started', source: { kind: 'app' }, delaySeconds: 30, throttle: { maxRuns: 2, perMinutes: 5 } },
      steps: [{ kind: 'message', agentId: 'pm', text: 'Check', delivery: 'steer', latestOnly: true, maxWaitMinutes: 3 }],
    }));
  });

  it('offers time and daily filters for all event kinds and shows them on the card', async () => {
    list = [action({
      trigger: { kind: 'event', event: 'app.returned', source: { kind: 'app' }, afterLocalTime: '08:00', oncePerDay: true },
    })];
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByText('Morning plan'));
    const card = await screen.findByTestId('action-card');
    expect(within(card).getByText(/at or after 8:00 AM local time, once per calendar day/)).toBeTruthy();
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Edit' })); });
    const form = await screen.findByTestId('action-form');
    expect((within(form).getByLabelText('After local time (optional)') as HTMLInputElement).value).toBe('08:00');
    expect(within(form).getByRole('switch', { name: 'Once per calendar day' })).toHaveAttribute('aria-checked', 'true');
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'agent.turn_ended' } }); });
    expect(within(form).getByRole('switch', { name: 'Once per calendar day' })).toHaveAttribute('aria-checked', 'true');
  });

  it('offers the return event with a configurable absence threshold', async () => {
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByTestId('actions-new'));
    const form = await screen.findByTestId('action-form');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Runs'), { target: { value: 'event' } }); });
    await act(async () => { fireEvent.change(within(form).getByLabelText('What happens'), { target: { value: 'app.returned' } }); });
    const absence = within(form).getByLabelText('Away for (minutes)') as HTMLInputElement;
    expect(absence.min).toBe('5');
    expect(absence.placeholder).toBe('30');
    expect(within(form).getAllByLabelText('Agent')).toHaveLength(1);
    expect(within(form).getByText(/Relaunching Clubhouse does not count/)).toBeTruthy();
  });

  it('shows remaining runs and the end time on a bounded action card', async () => {
    list = [action({ maxRuns: 5, runsUsed: 2, endsAt: new Date(2027, 0, 5, 9).getTime() })];
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByText('Morning plan'));
    const card = await screen.findByTestId('action-card');
    expect(within(card).getByText(/3 of 5 runs remaining\. Ends Jan 5, 2027 at 9:00 AM/)).toBeTruthy();
  });

  it('offers optional recurring limits and hides them for once', async () => {
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByTestId('actions-new'));
    const form = await screen.findByTestId('action-form');
    expect(within(form).getByLabelText('Ends at (optional)')).toBeTruthy();
    expect(within(form).getByLabelText('Maximum runs (optional)')).toBeTruthy();
    await act(async () => { fireEvent.change(within(form).getByLabelText('Runs'), { target: { value: 'once' } }); });
    expect(within(form).queryByLabelText('Maximum runs (optional)')).toBeNull();
    expect(within(form).queryByLabelText('Ends at (optional)')).toBeNull();
  });

  it('shows what actions do and four starters when there are none', async () => {
    await renderSettled(<ActionsSettingsView />);
    const empty = await screen.findByTestId('actions-empty');
    expect(within(empty).getAllByRole('button', { name: 'Use' })).toHaveLength(4);
    await act(async () => { fireEvent.click(within(empty).getAllByRole('button', { name: 'Use' })[0]); });
    expect(await screen.findByTestId('action-form')).toBeTruthy();
  });

  describe('Action form dismissal', () => {
    const ways = ['Escape', 'backdrop', 'Close', 'Cancel'];
    const dismiss = async (way: string) => {
      const form = screen.getByTestId('action-form');
      if (way === 'Escape') await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
      else if (way === 'backdrop') await act(async () => { fireEvent.click(form.parentElement!); });
      else await act(async () => { fireEvent.click(within(form).getByRole('button', { name: way })); });
    };

    it.each(ways)('closes a pristine new form via %s', async (way) => {
      const onClose = vi.fn();
      await renderSettled(<ActionForm open onClose={onClose} />);
      (await dismiss(way));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each(ways)('closes a pristine edit form via %s', async (way) => {
      const onClose = vi.fn();
      await renderSettled(<ActionForm open action={action({})} onClose={onClose} />);
      (await dismiss(way));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('treats a prefilled starter as pristine', async () => {
      const onClose = vi.fn();
      await renderSettled(<ActionForm open initial={action({})} onClose={onClose} />);
      (await dismiss('Escape'));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each(ways)('confirms dirty dismissal via %s', async (way) => {
      const onClose = vi.fn();
      await renderSettled(<ActionForm open action={action({})} onClose={onClose} />);
      await act(async () => { fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'My changed action' } }); });
      (await dismiss(way));
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep editing' })); });
      expect(screen.getByLabelText('Name')).toHaveValue('My changed action');
      (await dismiss(way));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard changes' })); });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('treats reverted changes as pristine', async () => {
      const onClose = vi.fn();
      await renderSettled(<ActionForm open action={action({})} onClose={onClose} />);
      await act(async () => { fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Changed' } }); });
      await act(async () => { fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Morning plan' } }); });
      (await dismiss('Escape'));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it.each(['Save', 'Run now'])('blocks every dismissal while %s is pending and shows its eventual error', async (operation) => {
      let fail!: (reason: Error) => void;
      const pending = new Promise<never>((_resolve, reject) => { fail = reject; });
      const api = window.clubhouse.actions;
      if (operation === 'Save') api.update = vi.fn(() => pending);
      else api.runNow = vi.fn(() => pending);
      const onClose = vi.fn();
      await renderSettled(<ActionForm open action={action({})} onClose={onClose} />);
      await act(async () => { fireEvent.click(within(screen.getByTestId('action-form')).getByRole('button', { name: operation })); });
      for (const way of ways) (await dismiss(way));
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: 'Discard changes?' })).toBeNull();
      fail(new Error('Operation failed'));
      expect(await screen.findByText('Operation failed')).toBeVisible();
      (await dismiss('Close'));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('says a quick agent step runs with Full access, with no Access choice', async () => {
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByTestId('actions-new'));
    const form = await screen.findByTestId('action-form');
    await act(async () => { fireEvent.change(within(form).getByLabelText('Step 1 type'), { target: { value: 'quick' } }); });
    expect(within(form).getByTestId('action-form-quick-access').textContent).toBe('Agent steps run with Full access, so they never stop to ask.');
    expect(within(form).queryByLabelText('Access')).toBeNull();
  });

  it('lists actions in plain words, with owner, last run and the reason a row needs attention', async () => {
    list = [
      action({}),
      action({ id: 'a2', name: 'Tidy', owner: { kind: 'dispatcher' }, enabled: false, offReason: 'Turned off: pm was deleted' }),
    ];
    await renderSettled(<ActionsSettingsView />);
    const rows = await screen.findAllByTestId('action-row');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Weekdays at 9:00 AM → Notify you')).toBeTruthy();
    expect(within(rows[0]).getByText('You')).toBeTruthy();
    expect(within(rows[0]).getByText('Not run yet')).toBeTruthy();
    expect(within(rows[1]).getByTestId('action-row-reason').textContent).toBe('Turned off: pm was deleted');
    expect(within(rows[1]).getByText('Dispatcher')).toBeTruthy();
  });

  it('shows an agent’s subscription as its own action that tells it (#3042)', async () => {
    list = [action({
      id: 's1', name: 'Tell the agent when main is pushed', owner: { kind: 'dispatcher' }, subscription: true,
      trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: 'nobody' } },
      steps: [{ kind: 'message', agentId: 'disp', text: 'You asked to be told when this happens.' }],
    })];
    await renderSettled(<ActionsSettingsView />);
    const rows = await screen.findAllByTestId('action-row');
    expect(within(rows[0]).getByText('When an agent goes to sleep → Tell the Dispatcher')).toBeTruthy();
  });

  it('names the Dispatcher by its display name as the creator (#3184)', async () => {
    await act(async () => { useDispatcherStore.setState({ state: { config: { name: 'Navi' } } } as never); });
    try {
      list = [
        action({ id: 'a2', name: 'Tidy', owner: { kind: 'dispatcher' } }),
        action({ id: 's1', name: 'Tell', owner: { kind: 'dispatcher' }, subscription: true, trigger: { kind: 'event', event: 'agent.slept', source: { kind: 'agent', agentId: 'nobody' } }, steps: [{ kind: 'message', agentId: 'disp', text: 'hi' }] }),
      ];
      await renderSettled(<ActionsSettingsView />);
      const rows = await screen.findAllByTestId('action-row');
      expect(within(rows[0]).getAllByText('Navi').length).toBeGreaterThan(0);
      expect(within(rows[0]).queryByText('Dispatcher')).toBeNull();
      expect(within(rows[1]).getByText('When an agent goes to sleep → Tell Navi')).toBeTruthy();
    } finally {
      await act(async () => { useDispatcherStore.setState({ state: null } as never); });
    }
  });

  it('turns an action off from its row', async () => {
    list = [action({})];
    await renderSettled(<ActionsSettingsView />);
    const toggle = await screen.findByRole('switch', { name: 'Morning plan' });
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(window.clubhouse.actions.setEnabled).toHaveBeenCalledWith('a1', false));
  });

  it('opens the card from a row', async () => {
    list = [action({ problem: 'Couldn’t wake pm: it is gone.' })];
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByText('Morning plan'));
    const card = await screen.findByTestId('action-card');
    expect(within(card).getByText(/Last run couldn’t finish/)).toBeTruthy();
    expect(await within(card).findByText('No runs yet.')).toBeTruthy();
  });

  it('shows queued message acceptance without claiming confirmed delivery', async () => {
    list = [action({ steps: [{ kind: 'message', agentId: 'pm', text: 'Plan the day' }] })];
    window.clubhouse.actions.history = vi.fn(async () => [{
      id: 'r1', actionId: 'a1', trigger: { kind: 'schedule' as const, at: 1 }, chain: [],
      startedAt: 1, endedAt: 2, outcome: 'done' as const,
      steps: [{ kind: 'message' as const, outcome: 'done' as const, detail: "Queued for pm's next turn", delivery: 'queued' as const, agentId: 'pm' }],
    }]);
    await renderSettled(<ActionsSettingsView />);
    await clickWhenReady(screen.findByText('Morning plan'));
    const run = await screen.findByTestId('action-run');
    expect(within(run).getByText("Queued for pm's next turn")).toBeTruthy();
    expect(within(run).getByText('The action fired. The message was queued, not confirmed delivered.')).toBeTruthy();
    expect(within(run).queryByText('Sent the message to pm')).toBeNull();
  });

  it('filters by owner and by turned off', () => {
    const all = [action({}), action({ id: 'b', owner: { kind: 'agent', agentId: 'x' } }), action({ id: 'c', enabled: false })];
    expect(filterActions(all, 'you').map((a) => a.id)).toEqual(['a1', 'c']);
    expect(filterActions(all, 'agents').map((a) => a.id)).toEqual(['b']);
    expect(filterActions(all, 'off').map((a) => a.id)).toEqual(['c']);
  });

  it('shows a single Message textarea for group_post and group_tap steps while keeping the generic text field for other steps', async () => {
    await renderSettled(<ActionForm open action={action({ steps: [{ kind: 'group_post', topic: 'updates', text: 'Hello' }] })} onClose={vi.fn()} />);
    const step = screen.getByTestId('action-step-0');
    expect(step.querySelectorAll('textarea')).toHaveLength(1);
    expect(within(step).getByLabelText('Message')).toHaveValue('Hello');
    expect(within(step).queryByLabelText('Prompt')).toBeNull();

    await act(async () => { fireEvent.change(within(step).getByLabelText('Step 1 type'), { target: { value: 'group_tap' } }); });
    expect(step.querySelectorAll('textarea')).toHaveLength(1);
    expect(within(step).getByLabelText('Message')).toHaveValue('Hello');
    expect(within(step).queryByLabelText('Prompt')).toBeNull();

    await act(async () => { fireEvent.change(within(step).getByLabelText('Step 1 type'), { target: { value: 'quick' } }); });
    expect(step.querySelectorAll('textarea')).toHaveLength(1);
    expect(within(step).getByLabelText('Task')).toHaveValue('Hello');
  });
});

it('offers canonical remote message targets by computer only for agent ownership, never as a source or wake target', async () => {
  const machine = 'aa:'.repeat(15) + 'aa';
  const id = `remote||${machine}||worker`;
  await act(async () => { useAnnexStore.setState({ devices: [{ fingerprint: machine, alias: 'Laptop', state: 'connected', role: 'member', kind: 'desktop' }] } as never); });
  await act(async () => { useRemoteProjectStore.setState({ remoteAgents: { [id]: { id, name: 'Worker', kind: 'durable', projectId: 'remote-project' } } } as never); });
  try {
    await renderSettled(<ActionForm open onClose={vi.fn()} action={action({ owner: { kind: 'agent', agentId: 'local' }, steps: [{ kind: 'message', agentId: `worker@${machine}`, text: 'Hello' }] })} />);
    expect(screen.getByRole('option', { name: 'Worker on Laptop' })).toHaveValue(`worker@${machine}`);
    await act(async () => { fireEvent.change(screen.getByLabelText('Step 1 type'), { target: { value: 'wake' } }); });
    expect(screen.queryByRole('option', { name: 'Worker on Laptop' })).toBeNull();
    await act(async () => { fireEvent.change(screen.getByLabelText('Runs'), { target: { value: 'event' } }); });
    expect(screen.queryByRole('option', { name: 'Worker on Laptop' })).toBeNull();
  } finally { await act(async () => { useRemoteProjectStore.setState({ remoteAgents: {} }); }); await act(async () => { useAnnexStore.setState({ devices: [] }); }); }
});

it('pauses ActionOwnerUsage periodic refresh while hidden and catches up on return', async () => {
  vi.useFakeTimers();
  const usage = vi.fn(async () => []);
  window.clubhouse.actions.usage = usage;
  render(<ActionOwnerUsage onOpen={vi.fn()} />);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(usage).toHaveBeenCalledTimes(1);

  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  usage.mockClear();
  await act(async () => {
    vi.advanceTimersByTime(120_000);
    await Promise.resolve();
  });
  expect(usage).toHaveBeenCalledTimes(0);

  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
  expect(usage).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

async function clickWhenReady(target: Promise<HTMLElement>) {
  const element = await target;
  await act(async () => { fireEvent.click(element); });
}
