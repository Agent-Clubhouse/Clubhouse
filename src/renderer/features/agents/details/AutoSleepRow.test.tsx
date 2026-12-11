import { useEffect } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within, act, cleanup } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../../shared/telemetry/renderer-protocol';
import { createChatViewState } from '../../../stores/chatStore';
import { useChatIdleSettingsStore } from '../../../stores/chatIdleSettingsStore';
import { useProjectStore } from '../../../stores/projectStore';
import { namespacedProjectId } from '../../../stores/remoteProjectStore';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../../telemetry/facade';
import { resetChatFlag } from '../chat/chat-flag';
import { AgentDetails } from './AgentDetails';
import { AutoSleepRow, autoSleepSource } from './AutoSleepRow';
import { useAgentDetailsStore } from './detailsStore';
import { useAutoSleep } from './useAutoSleep';

const agent: Agent = {
  id: 'a1', projectId: 'p1', name: 'faithful-urchin', kind: 'durable', status: 'running', color: 'teal',
  orchestrator: 'claude-code', worktreePath: '/work/proj/.clubhouse/agents/faithful-urchin',
};
const chat = createChatViewState('a1');

let saved: Record<string, unknown>;

beforeEach(() => {
  saved = {};
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/work/proj' }] as never });
  useAgentDetailsStore.setState({ open: true, settingsOpen: false, focus: null });
  useChatIdleSettingsStore.setState({ idleTimeoutMinutes: 30 } as never);
  window.clubhouse.settings.get = vi.fn(async () => ({ idleTimeoutMinutes: 30 })) as never;
  window.clubhouse.git.branchChanges = vi.fn(async () => ({ available: false, files: [] }));
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', ...saved })) as never;
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_p: string, _id: string, updates: Record<string, unknown>) => {
    if (updates.idleSleep === null) delete saved.idleSleep; else saved.idleSleep = updates.idleSleep;
  }) as never;
});

afterEach(() => {

  cleanup();
  useProjectStore.setState({ projects: [] });
});

async function openSettings() {
  await act(async () => { fireEvent.click(screen.getByTestId('details-card-settings-toggle')); });
  return within(screen.getByTestId('details-card-settings'));
}

describe('autoSleepSource', () => {
  it('says where the value comes from', () => {
    expect(autoSleepSource('inherit', 30)).toBe('App default: 30 min');
    expect(autoSleepSource(15, 240)).toBe('Set for this agent. App default: 4 h');
    expect(autoSleepSource('never', 0)).toBe('Set for this agent. App default: Never');
  });
});

describe('Auto-sleep in the Settings card (#2143, #2280)', () => {
  it('shows the app default for an agent that inherits', async () => {
    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(select.value).toBe('inherit');
    expect(card.getByRole('option', { name: 'App default (30 min)' })).toBeInTheDocument();
    expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('App default: 30 min');
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/work/proj', 'a1');
  });

  it('saves the agent\'s own value, and clears it back to inherit', async () => {
    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());

    await act(async () => { fireEvent.change(select, { target: { value: '15' } }); });
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenLastCalledWith('/work/proj', 'a1', { idleSleep: 15 });
    expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Set for this agent. App default: 30 min');

    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => expect(saved.idleSleep).toBe('never'));

    await act(async () => { fireEvent.change(select, { target: { value: 'inherit' } }); });
    await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenLastCalledWith('/work/proj', 'a1', { idleSleep: null }));
    expect(saved).not.toHaveProperty('idleSleep');
  });

  it('shows a saved value, including one outside the list', async () => {
    saved = { idleSleep: 45 };
    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    const select = (await openSettings()).getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('45'));
    expect(screen.getByRole('option', { name: 'After 45 min idle' })).toBeInTheDocument();
  });

  it('goes back to the saved value when the save fails', async () => {
    saved = { idleSleep: 60 };
    window.clubhouse.agent.updateDurableConfig = vi.fn(async () => { throw new Error('disk full'); }) as never;
    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('60'));
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Couldn’t save'));
    expect(select.value).toBe('60');
  });

  it('is left out for terminal agents, which don\'t idle-sleep', async () => {
    await renderSettled(<AgentDetails agent={agent} />);
    expect((await openSettings()).queryByTestId('details-auto-sleep')).not.toBeInTheDocument();
  });

  it('works in a popout, which has no project list, by asking main for the folder', async () => {
    await act(async () => { useProjectStore.setState({ projects: [] }); });
    const isPopout = window.clubhouse.window.isPopout;
    const list = window.clubhouse.project.list;
    window.clubhouse.window.isPopout = () => true;
    window.clubhouse.project.list = vi.fn(async () => [{ id: 'p1', name: 'proj', path: '/work/proj' }]) as never;
    try {
      await renderSettled(<AgentDetails agent={agent} chat={chat} />);
      const card = (await openSettings());
      const select = await card.findByTestId('details-auto-sleep') as HTMLSelectElement;
      await waitFor(() => expect(select).not.toBeDisabled());
      await act(async () => { fireEvent.change(select, { target: { value: '240' } }); });
      await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenLastCalledWith('/work/proj', 'a1', { idleSleep: 240 }));
    } finally {
      window.clubhouse.window.isPopout = isPopout;
      window.clubhouse.project.list = list;
    }
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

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

function expectAgentSettingsSaveFailed(items: RendererItem[], secretCanary: string): void {
  expect(items.map((item) => item.t)).toEqual(['event', 'exception']);
  const [eventItem, exceptionItem] = items;
  expect(eventItem).toMatchObject({
    t: 'event',
    name: 'clubhouse.ui.action_failed',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: 'agent_settings_save' },
      { key: 'error.type', kind: 'enum', value: 'unknown' },
    ]),
  });
  expect(exceptionItem).toMatchObject({
    t: 'exception',
    handled: true,
    errorType: 'Error',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: 'agent_settings_save' },
    ]),
  });
  expect(JSON.stringify(items)).not.toContain(secretCanary);
}

function AutoSleepHookHarness({
  target,
  targetChat,
  projectPath,
  onValue,
}: {
  target: Agent;
  targetChat?: ReturnType<typeof createChatViewState>;
  projectPath?: string;
  onValue: (value: ReturnType<typeof useAutoSleep>) => void;
}): null {
  const value = useAutoSleep(target, targetChat, projectPath);
  useEffect(() => { onValue(value); });
  return null;
}

describe('Auto-sleep save failure telemetry (#4729)', () => {
  let telemetryBridge: ReturnType<typeof createTelemetryBridge>;
  let origGetAgentRuntime: typeof window.clubhouse.chat.getAgentRuntime;
  let origGetExperimentalSettings: typeof window.clubhouse.app.getExperimentalSettings;

  beforeEach(async () => {
    origGetAgentRuntime = window.clubhouse.chat.getAgentRuntime;
    origGetExperimentalSettings = window.clubhouse.app.getExperimentalSettings;
    resetChatFlag();
    _resetRendererTelemetryForTests();
    telemetryBridge = createTelemetryBridge();
    initRendererTelemetry(telemetryBridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });
  });

  afterEach(() => {
    cleanup();
    window.clubhouse.chat.getAgentRuntime = origGetAgentRuntime;
    window.clubhouse.app.getExperimentalSettings = origGetExperimentalSettings;
    resetChatFlag();
    _resetRendererTelemetryForTests();
  });

  it('respects consent off, errors-only, and standard filtering while preserving rollback, inline feedback, and message redaction', async () => {
    saved = { idleSleep: 60 };
    let failureMessage = 'disk full: secret-autosleep-off';
    window.clubhouse.agent.updateDurableConfig = vi.fn(async () => {
      throw new Error(failureMessage);
    }) as never;

    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    const card = await openSettings();
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('60'));
    flushTelemetry();
    telemetryBridge.emit.mockClear();

    // Consent off: inline rollback preserved, zero telemetry emitted.
    _setStateForTests({ enabled: false, level: null });
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => {
      expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1);
      expect(select).not.toBeDisabled();
      expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Couldn’t save');
    });
    expect(select.value).toBe('60');
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Errors-only consent: emits agent_settings_save failure without leaking error text.
    failureMessage = 'disk full: secret-autosleep-errors';
    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => {
      expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(2);
      expect(select).not.toBeDisabled();
      expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Couldn’t save');
    });
    expect(select.value).toBe('60');
    expectAgentSettingsSaveFailed(flushEmitted(telemetryBridge), 'secret-autosleep-errors');
    telemetryBridge.emit.mockClear();

    // Standard consent: emits agent_settings_save failure without leaking error text.
    failureMessage = 'disk full: secret-autosleep-standard';
    _setStateForTests({ enabled: true, level: 'standard' });
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => {
      expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(3);
      expect(select).not.toBeDisabled();
      expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Couldn’t save');
    });
    expect(select.value).toBe('60');
    expectAgentSettingsSaveFailed(flushEmitted(telemetryBridge), 'secret-autosleep-standard');
  });

  it('keeps reporting bound to local durable saves and does not emit for direct AutoSleepRow callers or non-local/non-durable hooks', async () => {
    // 1. Direct AutoSleepRow caller (e.g. a hypothetical non-local caller) keeps inline error without emitting.
    await renderSettled(
      <AutoSleepRow
        idle={60}
        onChange={async () => { throw new Error('remote rejection: secret-direct-prop'); }}
      />,
    );
    const select = screen.getByTestId('details-auto-sleep') as HTMLSelectElement;
    flushTelemetry();
    telemetryBridge.emit.mockClear();
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => {
      expect(select).not.toBeDisabled();
      expect(screen.getByTestId('details-auto-sleep-source')).toHaveTextContent('Couldn’t save');
    });
    expect(select.value).toBe('60');
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // 2. Remote project agent via useAutoSleep never emits agent_settings_save.
    cleanup();
    let remoteHook!: ReturnType<typeof useAutoSleep>;
    const remoteAgent: Agent = { ...agent, projectId: namespacedProjectId('sat-1', 'p1') };
    await renderSettled(
      <AutoSleepHookHarness
        target={remoteAgent}
        targetChat={chat}
        projectPath="/work/proj"
        onValue={(value) => { remoteHook = value; }}
      />,
    );
    expect(remoteHook.showAutoSleep).toBe(false);
    flushTelemetry();
    telemetryBridge.emit.mockClear();
    await expect(remoteHook.onChange('never')).rejects.toThrow();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // 3. Non-durable (quick) agent via useAutoSleep never emits agent_settings_save.
    cleanup();
    let quickHook!: ReturnType<typeof useAutoSleep>;
    const quickAgent: Agent = { ...agent, kind: 'quick' };
    await renderSettled(
      <AutoSleepHookHarness
        target={quickAgent}
        targetChat={chat}
        projectPath="/work/proj"
        onValue={(value) => { quickHook = value; }}
      />,
    );
    expect(quickHook.showAutoSleep).toBe(false);
    flushTelemetry();
    telemetryBridge.emit.mockClear();
    await expect(quickHook.onChange('never')).rejects.toThrow();
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('emits no action_failed telemetry on a successful local Auto-sleep save', async () => {
    await renderSettled(<AgentDetails agent={agent} chat={chat} />);
    const card = await openSettings();
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    flushTelemetry();
    telemetryBridge.emit.mockClear();

    await act(async () => { fireEvent.change(select, { target: { value: '15' } }); });
    await waitFor(() => expect(saved.idleSleep).toBe(15));
    expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Set for this agent. App default: 30 min');
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });

  it('keeps mount-time config and runtime read rejections exempt from action_failed telemetry', async () => {
    window.clubhouse.app.getExperimentalSettings = vi.fn(async () => ({ chat: true })) as never;
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => {
      throw new Error('config read failed: secret-read-canary');
    }) as never;
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => {
      throw new Error('runtime read failed: secret-runtime-canary');
    }) as never;
    telemetryBridge.emit.mockClear();

    await renderSettled(<AgentDetails agent={{ ...agent, status: 'sleeping' }} />);
    await openSettings();
    await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalled());
    await waitFor(() => expect(window.clubhouse.chat.getAgentRuntime).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });

    const items = flushEmitted(telemetryBridge);
    expect(items.filter((item) => item.t === 'exception' || (item.t === 'event' && item.name === 'clubhouse.ui.action_failed'))).toEqual([]);
    expect(JSON.stringify(items)).not.toContain('secret-read-canary');
    expect(JSON.stringify(items)).not.toContain('secret-runtime-canary');
  });
});
