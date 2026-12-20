import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { emptyUsageSplit } from '../../../shared/dispatcher-usage';
import { createTelemetryBridge, expectActionFailed, flushEmitted } from '../../telemetry/__test-utils__/action-telemetry-fixture.qa';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useAgentDetailsStore } from '../agents/details/detailsStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { DispatcherSettingsView } from './DispatcherSettingsView';
import { cli, makeState } from './__test-utils__/dispatcher-settings-fixture.qa';

describe('DispatcherSettingsView failure telemetry (#4729)', () => {
  let telemetryBridge: ReturnType<typeof createTelemetryBridge>;

  beforeEach(async () => {
    _resetRendererTelemetryForTests();
    telemetryBridge = createTelemetryBridge();
    initRendererTelemetry(telemetryBridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });

    useDispatcherStore.setState({ setupOpen: false });
    useAgentDetailsStore.setState({ focus: null });
    useOrchestratorStore.setState({
      enabled: ['claude-code', 'codex-cli'],
      allOrchestrators: [cli('claude-code', 'Claude Code'), cli('codex-cli', 'Codex CLI')],
      loadSettings: async () => {},
    });

    window.clubhouse.dispatcher.get = vi.fn(async () => makeState());
    window.clubhouse.dispatcher.onChanged = vi.fn(() => () => {});
    window.clubhouse.dispatcher.getUsage = vi.fn(async () => emptyUsageSplit('2026-11-08'));
    window.clubhouse.dispatcher.listConnectableAgents = vi.fn(async () => []);
    window.clubhouse.agent.onConfigsChanged = vi.fn(() => () => {}) as never;
    window.clubhouse.agent.readIcon = vi.fn(async () => null);
    window.clubhouse.agent.updateDurable = vi.fn(async () => undefined) as never;
    window.clubhouse.agent.updateDurableConfig = vi.fn(async () => undefined);
    window.clubhouse.agent.removeIcon = vi.fn(async () => undefined) as never;
  });

  afterEach(() => {
    cleanup();
    _resetRendererTelemetryForTests();
  });

  async function renderSettings(state = makeState()) {
    window.clubhouse.dispatcher.get = vi.fn(async () => state);
    await act(async () => { render(<DispatcherSettingsView />); });
    expect(screen.getByRole('heading', { name: 'Identity' })).toBeInTheDocument();
  }

  it('reports agent_settings_save on identity save failure without leaking error text', async () => {
    window.clubhouse.agent.updateDurable = vi.fn(async () => {
      throw new Error('Identity write failed: secret-identity-canary');
    }) as never;

    await renderSettings();
    const input = screen.getByTestId('dispatcher-name') as HTMLInputElement;
    await act(async () => { fireEvent.change(input, { target: { value: 'Nova' } }); });
    await act(async () => { fireEvent.blur(input); });

    await waitFor(() => expect(screen.getByTestId('dispatcher-identity-error')).toHaveTextContent('Identity write failed: secret-identity-canary'));
    expect(input.value).toBe('Rosie');
    expectActionFailed(flushEmitted(telemetryBridge), 'agent_settings_save', 'secret-identity-canary');
  });

  it('reports agent_settings_save on behavior config and icon removal failures, respecting consent and errors level', async () => {
    window.clubhouse.agent.updateDurableConfig = vi.fn(async () => {
      throw new Error('Config save failed: secret-autosleep-canary');
    });
    window.clubhouse.agent.readIcon = vi.fn(async () => 'data:image/png;base64,abc');
    window.clubhouse.agent.removeIcon = vi.fn(async () => {
      throw new Error('Remove icon failed: secret-remove-icon-canary');
    }) as never;

    const base = makeState();
    await renderSettings({ ...base, config: { ...base.config!, icon: 'disp.png' } });

    await act(async () => {
      fireEvent.change(screen.getByTestId('dispatcher-auto-sleep'), { target: { value: 'inherit' } });
    });
    await waitFor(() => expect(screen.getByTestId('dispatcher-save-error')).toHaveTextContent('Config save failed: secret-autosleep-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'agent_settings_save', 'secret-autosleep-canary');
    telemetryBridge.emit.mockClear();

    const removeBtn = await screen.findByTestId('dispatcher-icon-remove');
    await act(async () => { fireEvent.click(removeBtn); });
    await waitFor(() => expect(screen.getByTestId('dispatcher-identity-error')).toHaveTextContent('Remove icon failed: secret-remove-icon-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'agent_settings_save', 'secret-remove-icon-canary');
    telemetryBridge.emit.mockClear();

    _setStateForTests({ enabled: false, level: null });
    await act(async () => { fireEvent.click(removeBtn); });
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.click(removeBtn); });
    expectActionFailed(flushEmitted(telemetryBridge), 'agent_settings_save', 'secret-remove-icon-canary');
  });

  it('keeps mount-time icon and usage reads exempt from telemetry', async () => {
    window.clubhouse.agent.readIcon = vi.fn(async () => {
      throw new Error('Icon unreadable');
    });
    window.clubhouse.dispatcher.getUsage = vi.fn(async () => {
      throw new Error('Usage store offline');
    });

    const base = makeState();
    await renderSettings({ ...base, config: { ...base.config!, icon: 'missing.png' } });

    await waitFor(() => expect(screen.getByTestId('dispatcher-usage-conversations-value')).toHaveTextContent('Couldn’t read it.'));
    expect(screen.getByTestId('dispatcher-usage-background-value')).toHaveTextContent('Couldn’t read it.');
    expect(screen.queryByTestId('dispatcher-icon-remove')).toBeNull();
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('emits nothing on no-op name blur or cancelling Runs on confirmation', async () => {
    await renderSettings();

    const input = screen.getByTestId('dispatcher-name') as HTMLInputElement;
    await act(async () => { fireEvent.change(input, { target: { value: '   ' } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(input.value).toBe('Rosie');
    expect(window.clubhouse.agent.updateDurable).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.change(screen.getByTestId('dispatcher-runs-on'), { target: { value: 'claude-code' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    });
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });
});
