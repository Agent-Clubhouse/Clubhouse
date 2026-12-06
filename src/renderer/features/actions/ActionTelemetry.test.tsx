import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ActionChatSummary, ActionView } from '../../../shared/actions';
import type { RemoteActionIntent, RemoteActionReceipt, RemoteActionsCatalog } from '../../../shared/remote-actions';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { ActionCard } from './ActionCard';
import { ActionForm } from './ActionForm';
import { ActionSummaryCard } from './ActionSummaryCard';
import { ActionsSettingsView } from './ActionsSettingsView';

function createTelemetryBridge(initialState = { enabled: true, level: 'standard' as const }) {
  return {
    emit: vi.fn<(batch: RendererBatch) => void>(),
    rendererReady: vi.fn(),
    getState: vi.fn(() => Promise.resolve(initialState)),
    onStateChanged: vi.fn(() => () => {}),
  };
}

function flushEmitted(bridge: ReturnType<typeof createTelemetryBridge>): RendererItem[] {
  flushTelemetry();
  return bridge.emit.mock.calls.flatMap(([batch]) => parseRendererBatch(batch));
}

function expectActionFailed(items: RendererItem[], action: string, secretCanary: string): void {
  expect(items.map((item) => item.t)).toEqual(['event', 'exception']);
  const [eventItem, exceptionItem] = items;
  expect(eventItem).toMatchObject({
    t: 'event',
    name: 'clubhouse.ui.action_failed',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
      { key: 'error.type', kind: 'enum', value: 'unknown' },
    ]),
  });
  expect(exceptionItem).toMatchObject({
    t: 'exception',
    handled: true,
    errorType: 'Error',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
    ]),
  });
  expect(JSON.stringify(items)).not.toContain(secretCanary);
}

function makeAction(over: Partial<ActionView> = {}): ActionView {
  return {
    id: 'a1',
    name: 'Morning plan',
    trigger: { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' },
    steps: [{ kind: 'notify', text: 'Plan the day' }],
    overlap: 'skip',
    owner: { kind: 'user' },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    running: false,
    ...over,
  };
}

function makeSummary(over: Partial<ActionChatSummary> = {}): ActionChatSummary {
  return {
    id: 'a1',
    name: 'Morning plan',
    trigger: 'Every weekday at 9:00 AM',
    steps: 'Notify you',
    enabled: true,
    ...over,
  };
}

function makeRemoteCatalog(): RemoteActionsCatalog {
  return {
    actions: [{
      ...makeAction({ id: 'remote-a1', name: 'Host workflow', enabled: true }),
      revision: 'a'.repeat(64),
    }],
    usage: [],
    context: { projects: [], agents: [], devices: [], groupProjects: [], orchestrators: [] },
  };
}

async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

describe('Actions UI failure telemetry (#4729)', () => {
  let telemetryBridge: ReturnType<typeof createTelemetryBridge>;

  beforeEach(async () => {
    _resetRendererTelemetryForTests();
    telemetryBridge = createTelemetryBridge();
    initRendererTelemetry(telemetryBridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });
    useAnnexClientStore.setState({ satellites: [] });
    window.clubhouse.actions.list = vi.fn(async () => []);
    window.clubhouse.actions.usage = vi.fn(async () => []);
    window.clubhouse.actions.history = vi.fn(async () => []);
  });

  afterEach(() => {
    cleanup();
    useAnnexClientStore.setState({ satellites: [] });
    _resetRendererTelemetryForTests();
  });

  it('reports action_create on ActionForm create failure without leaking error text', async () => {
    const onClose = vi.fn();
    window.clubhouse.actions.create = vi.fn(async () => {
      throw new Error('Create failed: secret-create-canary');
    });

    await renderSettled(
      <ActionForm
        open
        onClose={onClose}
        initial={{
          name: 'Daily note',
          trigger: { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' },
          steps: [{ kind: 'notify', text: 'Check queue' }],
          overlap: 'skip',
        }}
      />,
    );

    const form = screen.getByTestId('action-form');
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });

    await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent('Create failed: secret-create-canary'));
    expect(onClose).not.toHaveBeenCalled();
    expectActionFailed(flushEmitted(telemetryBridge), 'action_create', 'secret-create-canary');
  });

  it('reports action_update on ActionForm update failure and preserves inline feedback', async () => {
    const onClose = vi.fn();
    window.clubhouse.actions.update = vi.fn(async () => {
      throw new Error('Update failed: secret-update-canary');
    });

    await renderSettled(<ActionForm open action={makeAction()} onClose={onClose} />);

    const form = screen.getByTestId('action-form');
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });

    await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent('Update failed: secret-update-canary'));
    expect(onClose).not.toHaveBeenCalled();
    expectActionFailed(flushEmitted(telemetryBridge), 'action_update', 'secret-update-canary');
  });

  it('reports action_run on ActionForm Run now failure', async () => {
    window.clubhouse.actions.runNow = vi.fn(async () => {
      throw new Error('Runner busy: secret-form-run-canary');
    });

    await renderSettled(<ActionForm open action={makeAction()} onClose={vi.fn()} />);

    const form = screen.getByTestId('action-form');
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Run now' })); });

    await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent('Runner busy: secret-form-run-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'action_run', 'secret-form-run-canary');
  });

  it('respects telemetry consent off and errors-only filtering on ActionForm failures', async () => {
    window.clubhouse.actions.update = vi.fn(async () => {
      throw new Error('Update failed: secret-consent-canary');
    });

    _setStateForTests({ enabled: false, level: null });
    await renderSettled(<ActionForm open action={makeAction()} onClose={vi.fn()} />);
    const form = screen.getByTestId('action-form');
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });
    await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent('Update failed: secret-consent-canary'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.click(within(form).getByTestId('action-form-save')); });
    await waitFor(() => expect(window.clubhouse.actions.update).toHaveBeenCalledTimes(2));
    expectActionFailed(flushEmitted(telemetryBridge), 'action_update', 'secret-consent-canary');
  });

  it('reports action_run, action_toggle, and action_delete failures on ActionCard', async () => {
    const onClose = vi.fn();
    window.clubhouse.actions.runNow = vi.fn(async () => {
      throw new Error('Run failed: secret-card-run');
    });
    window.clubhouse.actions.setEnabled = vi.fn(async () => {
      throw new Error('Toggle failed: secret-card-toggle');
    });
    window.clubhouse.actions.delete = vi.fn(async () => {
      throw new Error('Delete failed: secret-card-delete');
    });

    await renderSettled(<ActionCard action={makeAction()} onClose={onClose} onEdit={vi.fn()} />);
    const card = screen.getByTestId('action-card');

    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Run now' })); });
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Run failed: secret-card-run'));
    expectActionFailed(flushEmitted(telemetryBridge), 'action_run', 'secret-card-run');
    telemetryBridge.emit.mockClear();

    await act(async () => { fireEvent.click(within(card).getByRole('switch', { name: 'Action on' })); });
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Toggle failed: secret-card-toggle'));
    expectActionFailed(flushEmitted(telemetryBridge), 'action_toggle', 'secret-card-toggle');
    telemetryBridge.emit.mockClear();

    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Delete' })); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Delete failed: secret-card-delete'));
    expect(onClose).not.toHaveBeenCalled();
    expectActionFailed(flushEmitted(telemetryBridge), 'action_delete', 'secret-card-delete');
  });

  it('keeps background ActionCard history read failures exempt from action_failed telemetry', async () => {
    window.clubhouse.actions.history = vi.fn(async () => {
      throw new Error('History store offline');
    });

    await renderSettled(<ActionCard action={makeAction()} onClose={vi.fn()} onEdit={vi.fn()} />);

    const card = screen.getByTestId('action-card');
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('History store offline'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('reports local ActionsSettingsView row toggle failures with consent, errors-only, and redaction controls', async () => {
    const rowAction = makeAction({ id: 'a1', name: 'Morning plan', enabled: true });
    window.clubhouse.actions.list = vi.fn(async () => [rowAction]);
    window.clubhouse.actions.setEnabled = vi.fn(async () => makeAction({ id: 'a1', name: 'Morning plan', enabled: false }));

    await renderSettled(<ActionsSettingsView />);
    const row = await screen.findByTestId('action-row');
    const toggle = within(row).getByRole('switch', { name: 'Morning plan' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    // Successful local toggle stays silent.
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(window.clubhouse.actions.setEnabled).toHaveBeenCalledWith('a1', false));
    expect(within(row).queryByRole('alert')).toBeNull();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    const setEnabled = vi.fn(async (): Promise<ActionView> => {
      throw new Error('Row toggle failed: secret-row-toggle-canary');
    });
    window.clubhouse.actions.setEnabled = setEnabled;

    // Consent off: inline alert and saved switch state preserved, no telemetry emitted.
    _setStateForTests({ enabled: false, level: null });
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Row toggle failed: secret-row-toggle-canary'));
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Errors-only: reports action_toggle without leaking message canary.
    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Row toggle failed: secret-row-toggle-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'action_toggle', 'secret-row-toggle-canary');
    telemetryBridge.emit.mockClear();

    // Standard: reports action_toggle without leaking message canary.
    _setStateForTests({ enabled: true, level: 'standard' });
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Row toggle failed: secret-row-toggle-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'action_toggle', 'secret-row-toggle-canary');
  });

  it('keeps remote ActionsSettingsView row toggle refusals inline-only and silent', async () => {
    const host = `remote-refusal-${crypto.randomUUID()}`;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-1', fingerprint: host, alias: 'Machine A', state: 'connected', connectionGeneration: 1 }],
    } as never);
    window.clubhouse.actions.setEnabled = vi.fn();
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => makeRemoteCatalog());
    window.clubhouse.annexClient.actionsAdmission = vi.fn(async () => ({
      operation: crypto.randomUUID(),
      admission: 'inert-host-admission',
    }));
    window.clubhouse.annexClient.actionsSubmit = vi.fn(async (_host: string, intent: RemoteActionIntent): Promise<RemoteActionReceipt> => ({
      operation: intent.operation,
      state: 'rejected',
      error: 'action_changed',
      detail: 'Remote refusal: secret-remote-refusal-canary',
    }));

    await renderSettled(<ActionsSettingsView />);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Actions computer'), { target: { value: host } });
    });

    const row = await screen.findByTestId('action-row');
    await act(async () => { fireEvent.click(within(row).getByRole('switch', { name: 'Host workflow' })); });

    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Remote refusal: secret-remote-refusal-canary'));
    expect(window.clubhouse.actions.setEnabled).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('keeps remote ActionsSettingsView row toggle transport failures unexpanded and silent', async () => {
    const host = `remote-failure-${crypto.randomUUID()}`;
    useAnnexClientStore.setState({
      satellites: [{ id: 'sat-2', fingerprint: host, alias: 'Machine B', state: 'connected', connectionGeneration: 1 }],
    } as never);
    window.clubhouse.actions.setEnabled = vi.fn();
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => makeRemoteCatalog());
    window.clubhouse.annexClient.actionsAdmission = vi.fn(async () => ({
      operation: crypto.randomUUID(),
      admission: 'inert-host-admission',
    }));
    window.clubhouse.annexClient.actionsSubmit = vi.fn(async (): Promise<RemoteActionReceipt> => {
      throw new Error('Remote transport failed: secret-remote-transport-canary');
    });

    await renderSettled(<ActionsSettingsView />);
    await act(async () => {
      fireEvent.change(screen.getByLabelText('Actions computer'), { target: { value: host } });
    });

    const row = await screen.findByTestId('action-row');
    await act(async () => { fireEvent.click(within(row).getByRole('switch', { name: 'Host workflow' })); });

    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('Remote transport failed: secret-remote-transport-canary'));
    expect(screen.getByRole('status')).toHaveTextContent('The host outcome is unconfirmed.');
    expect(window.clubhouse.actions.setEnabled).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('reports local ActionSummaryCard Turn off failures with consent, errors-only, and redaction controls', async () => {
    window.clubhouse.actions.list = vi.fn(async () => [makeAction({ id: 'a1', enabled: true })]);
    const setEnabled = vi.fn(async (): Promise<ActionView> => {
      throw new Error('Turn off failed: secret-summary-toggle-canary');
    });
    window.clubhouse.actions.setEnabled = setEnabled;

    await renderSettled(<ActionSummaryCard summary={makeSummary()} />);
    const card = screen.getByTestId('chat-action-summary');
    const turnOffButton = within(card).getByRole('button', { name: 'Turn off' });
    await waitFor(() => expect(turnOffButton).not.toBeDisabled());

    // Consent off: inline alert and On state preserved, no telemetry emitted.
    _setStateForTests({ enabled: false, level: null });
    await act(async () => { fireEvent.click(turnOffButton); });
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Turn off failed: secret-summary-toggle-canary'));
    expect(within(card).getByText('On')).toBeTruthy();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Errors-only: reports action_toggle without leaking message canary.
    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.click(turnOffButton); });
    await waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Turn off failed: secret-summary-toggle-canary'));
    await waitFor(() => expect(turnOffButton).not.toBeDisabled());
    expectActionFailed(flushEmitted(telemetryBridge), 'action_toggle', 'secret-summary-toggle-canary');
    telemetryBridge.emit.mockClear();

    // Standard: reports action_toggle without leaking message canary.
    _setStateForTests({ enabled: true, level: 'standard' });
    await act(async () => { fireEvent.click(turnOffButton); });
    await waitFor(() => expect(setEnabled).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('Turn off failed: secret-summary-toggle-canary'));
    await waitFor(() => expect(turnOffButton).not.toBeDisabled());
    expectActionFailed(flushEmitted(telemetryBridge), 'action_toggle', 'secret-summary-toggle-canary');
  });

  it('keeps disabled ActionSummaryCard states and background list read failures silent', async () => {
    window.clubhouse.actions.setEnabled = vi.fn();
    window.clubhouse.actions.list = vi.fn(async () => [makeAction({ id: 'a1', enabled: false })]);

    await renderSettled(<ActionSummaryCard summary={makeSummary({ enabled: false })} />);
    const offCard = screen.getByTestId('chat-action-summary');
    await waitFor(() => expect(within(offCard).getByText('Off')).toBeTruthy());
    expect(within(offCard).getByRole('button', { name: 'Turn off' })).toBeDisabled();
    expect(window.clubhouse.actions.setEnabled).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    cleanup();
    window.clubhouse.actions.list = vi.fn(async () => []);
    await renderSettled(<ActionSummaryCard summary={makeSummary()} />);
    await waitFor(() => expect(screen.getByText('No longer saved.')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeDisabled();
    expect(window.clubhouse.actions.setEnabled).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    cleanup();
    window.clubhouse.actions.list = vi.fn(async () => {
      throw new Error('Actions store offline: secret-list-canary');
    });
    await renderSettled(<ActionsSettingsView />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Actions store offline: secret-list-canary'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    cleanup();
    await renderSettled(<ActionSummaryCard summary={makeSummary()} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Actions store offline: secret-list-canary'));
    expect(screen.getByRole('button', { name: 'Turn off' })).toBeDisabled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });
});
