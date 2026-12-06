import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DISPATCHER_OFF, type DispatcherState } from '../../../shared/dispatcher-types';
import { DEFAULT_DISPATCHER_PERSONALITY } from '../../../shared/dispatcher-personality';
import { NO_DISPATCHER_SETUP } from '../../../shared/dispatcher-setup';
import { emptyUsageSplit } from '../../../shared/dispatcher-usage';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import type { OrchestratorInfo } from '../../../shared/types';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useAgentDetailsStore } from '../agents/details/detailsStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { DispatcherSettingsView } from './DispatcherSettingsView';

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

const cli = (id: string, displayName: string): OrchestratorInfo =>
  ({ id, displayName, shortName: displayName, capabilities: { permissions: true } }) as unknown as OrchestratorInfo;

function makeState(over: Partial<DispatcherState> = {}): DispatcherState {
  return {
    ...DISPATCHER_OFF,
    enabled: true,
    flagOn: true,
    savedOn: true,
    offReason: null,
    classic: false,
    running: false,
    agentId: 'disp',
    path: 'dispatcher-folder',
    config: {
      id: 'disp',
      name: 'Rosie',
      color: 'indigo',
      createdAt: 'now',
      orchestrator: 'codex-cli',
      idleSleep: 'never',
      runtimeMode: 'chat',
      access: 'full_access',
      freeAgentMode: true,
    },
    chatAgentId: 'disp-chat',
    chatPath: 'dispatcher-chat-folder',
    chatRunning: false,
    behavior: { level: 'standard', provider: 'codex-cli', auto: { ready: true } },
    models: { byHand: false, chat: null, work: null },
    personality: DEFAULT_DISPATCHER_PERSONALITY,
    setup: NO_DISPATCHER_SETUP,
    ...over,
  };
}

describe('DispatcherSettingsView Dispatcher-specific action telemetry (#4729)', () => {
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
    window.clubhouse.dispatcher.setPersonality = vi.fn(async () => makeState());
    window.clubhouse.dispatcher.setBehavior = vi.fn(async () => makeState());
    window.clubhouse.dispatcher.setModels = vi.fn(async () => makeState());
    window.clubhouse.dispatcher.forgetEverything = vi.fn(async () => ({ removed: 1, heldNews: 0 }));
    window.clubhouse.dispatcher.setEnabled = vi.fn(async () => makeState());
    window.clubhouse.agent.onConfigsChanged = vi.fn(() => () => {}) as never;
    window.clubhouse.agent.readIcon = vi.fn(async () => null);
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

  it('reports dispatcher_personality_save on failure and emits nothing on Cancel', async () => {
    window.clubhouse.dispatcher.setPersonality = vi.fn(async () => {
      throw new Error('Personality write failed: secret-personality-canary');
    });

    await renderSettings();
    const textarea = screen.getByTestId('dispatcher-personality') as HTMLTextAreaElement;
    await act(async () => { fireEvent.change(textarea, { target: { value: 'Speak briefly.' } }); });
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-personality-cancel')); });
    expect(window.clubhouse.dispatcher.setPersonality).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    await act(async () => { fireEvent.change(textarea, { target: { value: 'Speak briefly.' } }); });
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-personality-save')); });
    await waitFor(() => expect(screen.getByTestId('dispatcher-personality-error')).toHaveTextContent('Personality write failed: secret-personality-canary'));
    expect(textarea.value).toBe('Speak briefly.');
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_personality_save', 'secret-personality-canary');
  });

  it('reports dispatcher_behavior_save on failure and ignores no-op selection', async () => {
    window.clubhouse.dispatcher.setBehavior = vi.fn(async () => {
      throw new Error('Behavior write failed: secret-behavior-canary');
    });

    await renderSettings();
    const select = screen.getByTestId('dispatcher-behavior');
    await act(async () => { fireEvent.change(select, { target: { value: 'standard' } }); });
    expect(window.clubhouse.dispatcher.setBehavior).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    await act(async () => { fireEvent.change(select, { target: { value: 'thorough' } }); });
    await waitFor(() => expect(screen.getByTestId('dispatcher-behavior-error')).toHaveTextContent('Behavior write failed: secret-behavior-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_behavior_save', 'secret-behavior-canary');
  });

  it('reports dispatcher_models_save on by-hand toggle and per-role model save failures', async () => {
    window.clubhouse.dispatcher.setModels = vi.fn(async () => {
      throw new Error('Models toggle failed: secret-models-toggle-canary');
    });

    await renderSettings();
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-models-by-hand')); });
    await waitFor(() => expect(screen.getByTestId('dispatcher-models-error')).toHaveTextContent('Models toggle failed: secret-models-toggle-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_models_save', 'secret-models-toggle-canary');
    telemetryBridge.emit.mockClear();

    cleanup();
    window.clubhouse.dispatcher.setModels = vi.fn(async () => {
      throw new Error('Role model failed: secret-role-models-canary');
    });
    await renderSettings(makeState({
      models: {
        byHand: true,
        chat: { provider: 'codex-cli', model: 'default', effort: null, contextWindow: null },
        work: { provider: 'codex-cli', model: 'default', effort: null, contextWindow: null },
      },
    }));
    await act(async () => {
      fireEvent.change(screen.getByTestId('dispatcher-models-chat-provider'), { target: { value: 'claude-code' } });
    });
    await waitFor(() => expect(screen.getByTestId('dispatcher-models-chat-error')).toHaveTextContent('Role model failed: secret-role-models-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_models_save', 'secret-role-models-canary');
  });

  it('reports dispatcher_forget on confirmed failure and emits nothing on confirmation cancel', async () => {
    window.clubhouse.dispatcher.forgetEverything = vi.fn(async () => {
      throw new Error('Forget failed: secret-forget-canary');
    });

    await renderSettings();
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-forget')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-cancel')); });
    expect(window.clubhouse.dispatcher.forgetEverything).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-forget')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(screen.getByTestId('dispatcher-forget-error')).toHaveTextContent('Forget failed: secret-forget-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_forget', 'secret-forget-canary');
  });

  it('reports dispatcher_toggle on enable/disable failure and respects consent and errors-only filtering', async () => {
    window.clubhouse.dispatcher.setEnabled = vi.fn(async () => {
      throw new Error('Toggle failed: secret-toggle-canary');
    });

    await renderSettings();
    const toggle = screen.getByTestId('dispatcher-enabled');
    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => expect(screen.getByTestId('dispatcher-enabled-error')).toHaveTextContent('Toggle failed: secret-toggle-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_toggle', 'secret-toggle-canary');
    telemetryBridge.emit.mockClear();

    _setStateForTests({ enabled: false, level: null });
    await act(async () => { fireEvent.click(toggle); });
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.click(toggle); });
    expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_toggle', 'secret-toggle-canary');
  });
});
