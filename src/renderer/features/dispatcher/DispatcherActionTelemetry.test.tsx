import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID, type DispatcherState } from '../../../shared/dispatcher-types';
import { DEFAULT_DISPATCHER_PERSONALITY } from '../../../shared/dispatcher-personality';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import type { Agent, OrchestratorInfo } from '../../../shared/types';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { useAgentStore } from '../../stores/agentStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useToastStore } from '../../stores/toastStore';
import { useUIStore } from '../../stores/uiStore';
import { ClearChatHost, requestClearChat, requestStartFresh, StartFreshHost } from './ClearChat';
import { DispatcherSetup } from './DispatcherSetup';
import { useDispatcherStore } from './dispatcherStore';
import { useSetupDraftStore } from './setupDraft';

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
    savedOn: true,
    offReason: null,
    agentId: 'disp-work',
    path: 'dispatcher-dir',
    config: { id: 'disp-work', name: 'Dispatcher', color: 'indigo', createdAt: 'now', orchestrator: 'claude-code' },
    chatAgentId: 'disp',
    chatPath: 'dispatcher-chat-dir',
    behavior: { level: 'standard', provider: 'claude-code', auto: { ready: true } },
    personality: DEFAULT_DISPATCHER_PERSONALITY,
    setup: { status: 'pending', upgrade: false },
    ...over,
  };
}

const chatAgent = (over: Partial<Agent> = {}): Agent =>
  ({ id: 'disp', projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher', kind: 'durable', status: 'sleeping', color: 'indigo', ...over }) as Agent;

async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

describe('Dispatcher UI failure telemetry (#4729)', () => {
  let telemetryBridge: ReturnType<typeof createTelemetryBridge>;

  beforeEach(async () => {
    _resetRendererTelemetryForTests();
    telemetryBridge = createTelemetryBridge();
    initRendererTelemetry(telemetryBridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });

    useToastStore.setState({ toasts: [] });
    useSetupDraftStore.getState().reset();
    useAgentStore.setState({ agents: { disp: chatAgent() }, agentIcons: {} });
    useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: true });
    useOrchestratorStore.setState({
      enabled: ['claude-code', 'codex-cli'],
      allOrchestrators: [cli('claude-code', 'Claude Code'), cli('codex-cli', 'Codex CLI')],
      loadSettings: async () => {},
    });
    window.clubhouse.dispatcher.checkBehavior = vi.fn(async () => ({ ready: true as const }));
    window.clubhouse.dispatcher.tryPersonality = vi.fn(async () => ({ ok: true as const, text: 'Ready to help.' }));
    window.clubhouse.dispatcher.completeSetup = vi.fn(async () => makeState({ setup: { status: 'done', upgrade: false } }));
    window.clubhouse.dispatcher.setSetupStatus = vi.fn(async (status: 'later' | 'done') => makeState({ setup: { status, upgrade: false } }));
  });

  afterEach(() => {
    cleanup();
    useToastStore.setState({ toasts: [] });
    useDispatcherStore.getState().setState(DISPATCHER_OFF);
    useDispatcherStore.setState({ setupOpen: false });
    _resetRendererTelemetryForTests();
  });

  async function renderSetup(state = makeState(), props: { reopened?: boolean } = {}) {
    useDispatcherStore.getState().setState(state);
    const onClose = vi.fn();
    await renderSettled(<DispatcherSetup state={state} onClose={onClose} {...props} />);
    return { onClose };
  }

  describe('ClearChatHost and StartFreshHost', () => {
    it('reports dispatcher_clear_chat on failure and keeps toast feedback without leaking error text', async () => {
      window.clubhouse.dispatcher.clearChat = vi.fn(async () => {
        throw new Error('Clear failed: secret-clear-canary');
      });
      await renderSettled(<ClearChatHost />);
      act(() => requestClearChat('Dispatcher'));

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-clear-chat-confirm-button')); });

      expect(screen.getByTestId('dispatcher-clear-chat-confirm')).toBeTruthy();
      expect(useToastStore.getState().toasts.some((t) => t.message.includes('Clear failed: secret-clear-canary'))).toBe(true);
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_clear_chat', 'secret-clear-canary');

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });

    it('emits nothing when ClearChatDialog is cancelled', async () => {
      const clearSpy = vi.spyOn(window.clubhouse.dispatcher, 'clearChat');
      await renderSettled(<ClearChatHost />);
      act(() => requestClearChat('Dispatcher'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(clearSpy).not.toHaveBeenCalled();
      expect(flushEmitted(telemetryBridge)).toEqual([]);
      clearSpy.mockRestore();
    });

    it('reports dispatcher_restart on local StartFreshHost failure', async () => {
      window.clubhouse.dispatcher.startFresh = vi.fn(async () => {
        throw new Error('Restart failed: secret-restart-local');
      });
      await renderSettled(<StartFreshHost />);
      act(() => requestStartFresh('Dispatcher'));

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-start-fresh-work')); });

      expect(screen.getByTestId('dispatcher-start-fresh-confirm')).toBeTruthy();
      expect(useToastStore.getState().toasts.some((t) => t.message.includes('Restart failed: secret-restart-local'))).toBe(true);
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_restart', 'secret-restart-local');

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });

    it('reports dispatcher_restart on remote StartFreshHost failed receipt', async () => {
      window.clubhouse.annexClient.chatCommand = vi.fn(async () => ({
        status: 'failed' as const,
        error: { message: 'Host refused: secret-restart-remote' },
      }));
      await renderSettled(<StartFreshHost />);
      act(() => requestStartFresh('Remote Dispatcher', 'host-1'));

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-start-fresh-both')); });

      expect(screen.getByTestId('dispatcher-start-fresh-confirm')).toBeTruthy();
      expect(useToastStore.getState().toasts.some((t) => t.message.includes('Host refused: secret-restart-remote'))).toBe(true);
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_restart', 'secret-restart-remote');

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
  });

  describe('DispatcherSetup', () => {
    const advanceStep = async () => {
      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-next')); });
    };

    it('reports dispatcher_setup_save when Finish fails and respects consent and errors-only filtering', async () => {
      window.clubhouse.dispatcher.completeSetup = vi.fn(async () => {
        throw new Error('Disk full: secret-setup-save');
      });
      const { onClose } = await renderSetup();
      await advanceStep();
      await advanceStep();

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-finish')); });
      expect(screen.getByTestId('dispatcher-setup-error').textContent).toContain('Disk full: secret-setup-save');
      expect(onClose).not.toHaveBeenCalled();
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_setup_save', 'secret-setup-save');
      telemetryBridge.emit.mockClear();

      _setStateForTests({ enabled: false, level: null });
      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-finish')); });
      expect(flushEmitted(telemetryBridge)).toEqual([]);

      _setStateForTests({ enabled: true, level: 'errors' });
      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-finish')); });
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_setup_save', 'secret-setup-save');
    });

    it('reports dispatcher_setup_skip when Set up later fails, and emits nothing on reopened Cancel', async () => {
      window.clubhouse.dispatcher.setSetupStatus = vi.fn(async () => {
        throw new Error('Skip failed: secret-setup-skip');
      });
      const { onClose } = await renderSetup();

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-later')); });
      expect(screen.getByTestId('dispatcher-setup-error').textContent).toContain('Skip failed: secret-setup-skip');
      expect(onClose).not.toHaveBeenCalled();
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_setup_skip', 'secret-setup-skip');
      telemetryBridge.emit.mockClear();

      cleanup();
      useSetupDraftStore.getState().reset();
      const reopened = await renderSetup(makeState({ setup: { status: 'done', upgrade: false } }), { reopened: true });
      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-later')); });
      expect(reopened.onClose).toHaveBeenCalledTimes(1);
      expect(flushEmitted(telemetryBridge)).toEqual([]);
    });

    it('reports dispatcher_setup_image on pickIcon failure, and emits nothing when the picker is cancelled', async () => {
      window.clubhouse.agent.pickIcon = vi.fn(async () => null);
      await renderSetup();

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-image')); });
      await waitFor(() => expect(window.clubhouse.agent.pickIcon).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(flushEmitted(telemetryBridge)).toEqual([]);

      window.clubhouse.agent.pickIcon = vi.fn(async () => {
        throw new Error('Unreadable icon: secret-icon-path');
      });
      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-image')); });
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Unreadable icon: secret-icon-path'));
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_setup_image', 'secret-icon-path');
    });

    it('keeps background checkBehavior readiness probe failures exempt from telemetry', async () => {
      window.clubhouse.dispatcher.checkBehavior = vi.fn(async () => {
        throw new Error('Readiness probe unavailable');
      });
      await renderSetup();
      await advanceStep();

      await waitFor(() => expect(window.clubhouse.dispatcher.checkBehavior).toHaveBeenCalledWith('claude-code', 'standard'));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByTestId('dispatcher-setup-auto')).toBeNull();
      expect(flushEmitted(telemetryBridge)).toEqual([]);
    });

    it('reports dispatcher_try_personality on unexpected throw, and emits nothing on expected { ok: false } outcome', async () => {
      window.clubhouse.dispatcher.tryPersonality = vi.fn(async () => ({
        ok: false as const,
        error: 'Couldn’t get a reply. It took too long.',
      }));
      await renderSetup();
      await advanceStep();
      await advanceStep();

      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-try')); });
      expect(screen.getByTestId('dispatcher-setup-reply-error').textContent).toBe('Couldn’t get a reply. It took too long.');
      expect(flushEmitted(telemetryBridge)).toEqual([]);

      window.clubhouse.dispatcher.tryPersonality = vi.fn(async () => {
        throw new Error('Preview IPC failed: secret-try-canary');
      });
      await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-setup-try')); });
      expect(screen.getByTestId('dispatcher-setup-reply-error').textContent).toContain('Preview IPC failed: secret-try-canary');
      expectActionFailed(flushEmitted(telemetryBridge), 'dispatcher_try_personality', 'secret-try-canary');
    });
  });
});
