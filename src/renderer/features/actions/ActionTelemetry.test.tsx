import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ActionView } from '../../../shared/actions';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { ActionCard } from './ActionCard';
import { ActionForm } from './ActionForm';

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
    window.clubhouse.actions.history = vi.fn(async () => []);
  });

  afterEach(() => {
    cleanup();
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
});
