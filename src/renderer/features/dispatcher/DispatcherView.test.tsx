import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen, fireEvent, within, waitFor, cleanup } from '@testing-library/react';

vi.mock('../agents/chat/AgentRuntimePane', () => ({
  AgentRuntimePane: ({ agent }: { agent: { id: string } }) => <div data-testid="runtime-pane">{agent.id}</div>,
}));
vi.mock('../agents/AgentTerminal', () => ({ AgentTerminal: () => null }));
vi.mock('./DispatcherSetup', () => ({ DispatcherSetup: () => <div data-testid="dispatcher-setup-stub" /> }));
vi.mock('./voice/VoiceControls', () => ({
  // The stub raises and drops the call screen the way VoiceControls tells the view.
  VoiceControls: ({ onScreenChange }: { onScreenChange?: (up: boolean) => void }) => (
    <div data-testid="voice-controls-stub">
      <button type="button" data-testid="stub-screen-up" onClick={() => onScreenChange?.(true)} />
      <button type="button" data-testid="stub-screen-down" onClick={() => onScreenChange?.(false)} />
    </div>
  ),
}));

import { DISPATCHER_OFF, DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestrationCards } from '../agents/helpers/OrchestrationCards';
import { DispatcherView } from './DispatcherView';
import { useDispatcherStore } from './dispatcherStore';
import { ClearChatHost, StartFreshHost } from './ClearChat';
import { useDispatcherDebugStore } from './dispatcherDebug';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteDispatcherSelection } from './remoteDispatcherSelection';
import { useChatStore } from '../../stores/chatStore';

const dispatcher = (over: Partial<Agent> = {}): Agent =>
  ({ id: 'disp', projectId: DISPATCHER_PROJECT_ID, name: 'Dispatcher', kind: 'durable', status: 'sleeping', color: 'indigo', ...over }) as Agent;

beforeEach(() => {
  useRemoteDispatcherSelection.getState().select(null);
  useProjectStore.setState({ projects: [], activeProjectId: null });
  useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: true });
  useDispatcherStore.getState().setState({ enabled: true, flagOn: true, agentId: 'disp-work', path: 'dispatcher-work-dir', chatAgentId: 'disp', chatPath: 'dispatcher-dir', config: null });
});
afterEach(() => {
  cleanup();
  useAnnexClientStore.setState({ satellites: [] });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useDispatcherStore.setState({ loadError: null });
});

describe('DispatcherView debug view (#3188)', () => {
  afterEach(() => { cleanup(); useDispatcherDebugStore.setState({ on: false, workOpen: false }); });

  it('shows its controller\'s chat, read-only, while the debug view is on and its row chose it', async () => {
    const read = vi.fn(async () => [
      { agentId: 'disp-work', sessionId: 's', seq: 1, ts: 1, type: 'agent_message', data: { messageId: 'a1', text: 'Checking the agents.' } },
    ]);
    const original = window.clubhouse.chat.readTranscript;
    window.clubhouse.chat.readTranscript = read as unknown as typeof original;
    await act(async () => { useChatStore.setState({ agents: {}, loading: {}, partial: {}, loaded: {} }); });
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await act(async () => { useDispatcherDebugStore.setState({ on: true, workOpen: true }); });
    await renderSettled(<DispatcherView />);
    const view = screen.getByTestId('dispatcher-work-view');
    expect(view.getAttribute('data-agent-id')).toBe('disp-work');
    expect(screen.getByTestId('dispatcher-work-note').textContent).toBe('Debug view of the Dispatcher’s controller. Read only.');
    expect(await screen.findByText('Checking the agents.')).toBeTruthy();
    expect(read).toHaveBeenCalledWith('disp-work', 1500);
    expect(screen.queryByTestId('runtime-pane')).toBeNull();
    expect(screen.queryByLabelText('Message')).toBeNull();
    window.clubhouse.chat.readTranscript = original;
  });

  it('shows the Dispatcher\'s own chat when the debug view is off, whatever its row last chose', async () => {
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await act(async () => { useDispatcherDebugStore.setState({ on: false, workOpen: true }); });
    await renderSettled(<DispatcherView />);
    expect(screen.queryByTestId('dispatcher-work-view')).toBeNull();
    expect(screen.getByTestId('runtime-pane').textContent).toBe('disp');
  });

  it('shows a read-only helper or scribe stream when selected in debug mode, and returns to chat when debug turns off (#4757)', async () => {
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'scribeDetail').mockResolvedValue({
      scribe: {
        scribeId: 'sc-1',
        title: 'Wave watch',
        status: 'active',
        running: false,
        activeHelperAgentId: null,
        latestHelperAgentId: null,
        provider: 'codex-cli',
        model: 'gpt-5-mini',
        effort: null,
        expiresAt: null,
        createdAt: 1,
        updatedAt: 1,
        lastPass: 0,
        lastPassAt: null,
        cursor: 0,
        brief: 'Watch agents.',
        goals: [],
        workingNotes: null,
        rawEventCount: 0,
        episodeCount: 0,
        openFindingsCount: 0,
        spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 0 },
      },
      recentEpisodes: [],
      passHelpers: [],
    });
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await act(async () => {
      useDispatcherDebugStore.setState({ on: true, debugTarget: { kind: 'helper', agentId: 'ctrl_h1' } });
    });
    await renderSettled(<DispatcherView />);
    expect(screen.getByTestId('dispatcher-helper-debug-view').getAttribute('data-agent-id')).toBe('ctrl_h1');
    expect(screen.queryByTestId('runtime-pane')).toBeNull();

    await act(async () => {
      useDispatcherDebugStore.setState({ debugTarget: { kind: 'scribe', scribeId: 'sc-1', agentId: null } });
    });
    expect(await screen.findByTestId('dispatcher-scribe-debug-view')).toBeInTheDocument();

    await act(async () => { useDispatcherDebugStore.getState().setOn(false); });
    expect(screen.queryByTestId('dispatcher-scribe-debug-view')).toBeNull();
    expect(screen.getByTestId('runtime-pane').textContent).toBe('disp');
    vi.restoreAllMocks();
  });
});

describe('DispatcherView Inspect tab (#3912)', () => {
  const inspector = () => window.clubhouse.dispatcher.inspector;
  const calls = () => [inspector().instructions, inspector().skills, inspector().memoryIndex, inspector().memoryAccess, inspector().helpers]
    .map((fn) => vi.mocked(fn).mock.calls.length);

  beforeEach(() => {
    for (const name of ['instructions', 'skills', 'memoryIndex', 'memoryAccess', 'helpers'] as const) vi.spyOn(inspector(), name);
    useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useDispatcherDebugStore.setState({ on: false, workOpen: false, debugTarget: null, helpers: [], scribes: [] });
  });

  it('has no tabs and fetches nothing with debug off', async () => {
    await act(async () => { useDispatcherDebugStore.setState({ on: false }); });
    await renderSettled(<DispatcherView />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByTestId('dispatcher-tab-inspect')).toBeNull();
    expect(screen.getByTestId('runtime-pane').textContent).toBe('disp');
    expect(calls()).toEqual([0, 0, 0, 0, 0]);
  });

  it('offers Chat and Inspect with debug on, fetching only once Inspect is chosen, with the chat kept mounted', async () => {
    await act(async () => { useDispatcherDebugStore.setState({ on: true }); });
    await renderSettled(<DispatcherView />);
    const tabs = screen.getByRole('tablist', { name: 'Dispatcher view' });
    expect(within(tabs).getAllByRole('tab').map((t) => t.textContent)).toEqual(['Chat', 'Inspect']);
    expect(screen.getByTestId('dispatcher-tab-chat').getAttribute('aria-selected')).toBe('true');
    expect(calls()).toEqual([0, 0, 0, 0, 0]);

    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-tab-inspect')); });
    expect(await screen.findByTestId('dispatcher-inspector')).toBeTruthy();
    await waitFor(() => expect(calls()).toEqual([1, 1, 1, 1, 1]));
    // Hidden, not unmounted: the chat keeps its state.
    expect(screen.getByTestId('runtime-pane')).toBeTruthy();
    expect(screen.getByTestId('dispatcher-chat-panel').className).toContain('hidden');

    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-tab-chat')); });
    expect(screen.queryByTestId('dispatcher-inspector')).toBeNull();
    expect(screen.getByTestId('dispatcher-chat-panel').className).not.toContain('hidden');
  });

  it('keeps voice, and its microphone indicator, outside the tabs: Inspect never hides it', async () => {
    await act(async () => { useDispatcherDebugStore.setState({ on: true }); });
    await renderSettled(<DispatcherView />);
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-tab-inspect')); });
    await screen.findByTestId('dispatcher-inspector');
    const voice = screen.getByTestId('voice-controls-stub');
    expect(screen.getByTestId('dispatcher-chat-panel').contains(voice)).toBe(false);
    expect(screen.getByRole('tablist').parentElement?.contains(voice) ?? false).toBe(false);
    expect(voice.closest('.hidden')).toBeNull();
  });

  it('makes the chat behind the voice call screen inert while it is up, and only then', async () => {
    await renderSettled(<DispatcherView />);
    const behind = screen.getByTestId('dispatcher-behind-call');
    expect(behind.contains(screen.getByTestId('runtime-pane'))).toBe(true);
    expect(behind.hasAttribute('inert')).toBe(false);
    await act(async () => { fireEvent.click(screen.getByTestId('stub-screen-up')); });
    expect(behind.hasAttribute('inert')).toBe(true);
    // Voice itself (where the call screen lives) is never inside what goes inert.
    expect(behind.contains(screen.getByTestId('voice-controls-stub'))).toBe(false);
    await act(async () => { fireEvent.click(screen.getByTestId('stub-screen-down')); });
    expect(behind.hasAttribute('inert')).toBe(false);
  });

  it('drops the tab and the inspector when debug is turned off, and comes back on Chat', async () => {
    await act(async () => { useDispatcherDebugStore.setState({ on: true }); });
    await renderSettled(<DispatcherView />);
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-tab-inspect')); });
    await screen.findByTestId('dispatcher-inspector');
    act(() => useDispatcherDebugStore.setState({ on: false }));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByTestId('dispatcher-inspector')).toBeNull();
    expect(screen.getByTestId('runtime-pane')).toBeTruthy();
    act(() => useDispatcherDebugStore.setState({ on: true }));
    expect(screen.getByTestId('dispatcher-tab-chat').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('dispatcher-inspector')).toBeNull();
  });
});

describe('DispatcherView', () => {
  it('opens a selected remote Dispatcher chat without waking the local controller', async () => {
    const wake = vi.spyOn(window.clubhouse.dispatcher, 'wake').mockResolvedValue();
    const remote = dispatcher({ id: 'remote||s1||chat', projectId: 'remote||s1||__dispatcher__', name: 'Tael', status: 'running' });
    await act(async () => { useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: remote } }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 's1', alias: 'Mini', fingerprint: 'FP1', state: 'connected', snapshot: { dispatcher: { agent: { ...remote, id: 'chat', projectId: DISPATCHER_PROJECT_ID } } } }] } as never); });
    useRemoteDispatcherSelection.getState().select('fp1');
    await renderSettled(<DispatcherView />);
    expect(screen.getByTestId('runtime-pane')).toHaveTextContent(remote.id);
    expect(wake).not.toHaveBeenCalled();
  });

  it('shows a selected Dispatcher’s status until this computer has its chat, then the chat', async () => {
    const chat = { id: 'chat', projectId: DISPATCHER_PROJECT_ID, name: 'Tael', kind: 'durable', status: 'running', executionMode: 'chat' };
    useRemoteDispatcherSelection.getState().select('fp1');
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 's1', alias: 'Mini', fingerprint: 'fp1', state: 'connected', snapshotReceipt: 'main-snapshot-receipt', snapshot: { dispatcher: { enabled: false, agent: null }, dispatcherPresence: { remotes: [] } } }] } as never); });
    await renderSettled(<DispatcherView />);
    expect(screen.getByTestId('remote-dispatcher-details')).toBeInTheDocument();
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('unavailable');
    expect(screen.queryByTestId('other-machines-empty')).not.toBeInTheDocument();
    act(() => useAnnexClientStore.setState({ satellites: [{ id: 's1', alias: 'Mini', fingerprint: 'fp1', state: 'connected', snapshot: { dispatcher: { agent: chat } } }] } as never));
    expect(screen.getByTestId('runtime-pane')).toHaveTextContent('remote||s1||chat');
    expect(screen.queryByTestId('remote-dispatcher-details')).toBeNull();
  });

  it('says why there is no chat for a selected Dispatcher this computer has no connection to', async () => {
    const wake = vi.spyOn(window.clubhouse.dispatcher, 'wake').mockResolvedValue();
    const presence = vi.spyOn(window.clubhouse.dispatcher, 'getPresence').mockResolvedValue({ remotes: [{ machineId: 'fp1', machineName: 'Mini', address: 'work@fp1', dispatcherName: 'Tael', label: 'Tael on Mini', state: 'online', link: { state: 'active' } }] });
    await act(async () => { useAnnexClientStore.setState({ satellites: [] }); });
    useRemoteDispatcherSelection.getState().select('fp1');
    await renderSettled(<DispatcherView />);
    expect(await screen.findByText('Tael on Mini')).toBeInTheDocument();
    expect(screen.getByTestId('remote-dispatcher-details')).toHaveTextContent('isn’t connected to Mini yet');
    expect(wake).not.toHaveBeenCalled();
    presence.mockRestore();
  });

  it('does not wake the controller when opening its chat, including when already running (#4118)', async () => {
    const wake = vi.spyOn(window.clubhouse.dispatcher, 'wake').mockResolvedValue();
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await renderSettled(<DispatcherView />);
    await act(async () => {});
    expect(wake).not.toHaveBeenCalled();
  });

  it('shows the chat or terminal pane while it runs', async () => {
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await renderSettled(<DispatcherView />);
    expect(screen.getByTestId('runtime-pane').textContent).toBe('disp');
  });

  it("shows the sleeping view, whose menu leaves out what doesn't apply", async () => {
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher() } }); });
    await renderSettled(<DispatcherView />);
    expect(screen.getByTestId('sleeping-agent')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('sleeping-more')); });
    const menu = screen.getByTestId('agent-context-menu');
    for (const id of ['delete', 'apply-persona', 'extract-persona']) {
      expect(within(menu).queryByTestId(`ctx-${id}`)).toBeNull();
    }
    expect(within(menu).getByTestId('ctx-settings')).toBeTruthy();
    expect(within(menu).getByTestId('ctx-popout')).toBeTruthy();
  });

  it('shows where its chat went while it is popped out, and the chat again once it comes back (#3235)', async () => {
    let popouts = [{ windowId: 7, params: { type: 'agent', agentId: 'disp', projectId: DISPATCHER_PROJECT_ID } }];
    let changed: () => void = () => {};
    const list = vi.spyOn(window.clubhouse.window, 'listPopouts').mockImplementation(async () => popouts as never);
    const onChanged = vi.spyOn(window.clubhouse.window, 'onPopoutsChanged').mockImplementation((cb: () => void) => { changed = cb; return () => {}; });
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await renderSettled(<DispatcherView />);
    expect(await screen.findByTestId('popped-out-placeholder')).toBeTruthy();
    expect(screen.queryByTestId('runtime-pane')).toBeNull();
    popouts = [];
    act(() => changed());
    expect(await screen.findByTestId('runtime-pane')).toBeTruthy();
    list.mockRestore();
    onChanged.mockRestore();
  });

  it.each([
    ['running', { status: 'running' }, true],
    ['sleeping', { status: 'sleeping' }, false],
    ['failed', { status: 'error' }, false],
    ['headless', { status: 'running', headless: true }, false],
  ] as const)('while popped out, offers voice only for a running chat (%s)', async (_name, overrides, shown) => {
    const list = vi.spyOn(window.clubhouse.window, 'listPopouts').mockResolvedValue([{ windowId: 7, params: { type: 'agent', agentId: 'disp' } }] as never);
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher(overrides as never) } }); });
    await renderSettled(<DispatcherView />);
    expect(await screen.findByTestId('popped-out-placeholder')).toBeTruthy();
    expect(!!screen.queryByTestId('voice-controls-stub')).toBe(shown);
    list.mockRestore();
  });

  it('still shows setup while its chat is popped out', async () => {
    const list = vi.spyOn(window.clubhouse.window, 'listPopouts').mockResolvedValue([{ windowId: 7, params: { type: 'agent', agentId: 'disp' } }] as never);
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await act(async () => { useDispatcherStore.getState().setState({ ...useDispatcherStore.getState().state!, config: {} as never, setup: { status: 'pending' } as never }); });
    await renderSettled(<DispatcherView />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    expect(screen.getByTestId('dispatcher-setup-stub')).toBeTruthy();
    expect(screen.queryByTestId('popped-out-placeholder')).toBeNull();
    list.mockRestore();
  });

  it('offers Start new chat in its menu, which asks first and then starts the conversation over (#3043)', async () => {
    const clearChat = vi.spyOn(window.clubhouse.dispatcher, 'clearChat');
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher() } }); });
    await renderSettled(<><DispatcherView /><ClearChatHost /></>);
    await act(async () => { fireEvent.click(screen.getByTestId('sleeping-more')); });
    await act(async () => { fireEvent.click(within(screen.getByTestId('agent-context-menu')).getByTestId('ctx-clear-chat')); });
    const confirm = await waitFor(() => screen.getByTestId('dispatcher-clear-chat-confirm'));
    expect(screen.getByRole('dialog', { name: 'Start a new chat?' })).toBe(confirm);
    expect(confirm.textContent).toContain('Dispatcher still remembers');
    expect(confirm).toHaveAccessibleDescription(/keeps working on what it is handling/);
    expect(within(confirm).getByRole('button', { name: 'Start new chat' })).toBeTruthy();
    expect(clearChat).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTestId('dispatcher-clear-chat-confirm-button')); });
    await waitFor(() => expect(screen.queryByTestId('dispatcher-clear-chat-confirm')).toBeNull());
    expect(clearChat).toHaveBeenCalledTimes(1);
    clearChat.mockRestore();
  });

  it('offers Restart Dispatcher in its menu, keeping the chat or starting it over too, and keeping everything else (#3240)', async () => {
    const startFresh = vi.spyOn(window.clubhouse.dispatcher, 'startFresh').mockResolvedValue({ work: 'next_start' });
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher() } }); });
    await renderSettled(<><DispatcherView /><StartFreshHost /></>);
    await act(async () => { fireEvent.click(screen.getByTestId('sleeping-more')); });
    await act(async () => { fireEvent.click(within(screen.getByTestId('agent-context-menu')).getByTestId('ctx-start-fresh')); });
    const confirm = await waitFor(() => screen.getByTestId('dispatcher-start-fresh-confirm'));
    expect(screen.getByRole('dialog', { name: 'Restart Dispatcher?' })).toBe(confirm);
    expect(confirm.textContent).toContain('Anything it is handling or has queued stops');
    expect(confirm.textContent).toContain('Work it already gave to other agents keeps going and is not undone.');
    expect(confirm.textContent).toContain('Memory, agents, connections, Actions and settings stay as they are either way.');
    expect(confirm.textContent).toContain('If Dispatcher is asleep, the restart happens when it next wakes.');
    expect(confirm.textContent).not.toMatch(/controller|both conversations/i);
    expect(confirm).toHaveAccessibleDescription(/Anything it is handling or has queued stops/);
    expect(startFresh).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: 'Restart, keep chat' })); });
    await waitFor(() => expect(screen.queryByTestId('dispatcher-start-fresh-confirm')).toBeNull());
    expect(startFresh).toHaveBeenCalledWith('work');

    await act(async () => { fireEvent.click(screen.getByTestId('sleeping-more')); });
    await act(async () => { fireEvent.click(within(screen.getByTestId('agent-context-menu')).getByTestId('ctx-start-fresh')); });
    await act(async () => { fireEvent.click(await waitFor(() => screen.getByTestId('dispatcher-start-fresh-both'))); });
    await waitFor(() => expect(startFresh).toHaveBeenCalledWith('both'));
    startFresh.mockRestore();
  });

  it('sends a failed launch to Settings > Dispatcher, not the agent settings view', async () => {
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'error', errorMessage: 'claude not found' }) }, agentSettingsOpenFor: null }); });
    await renderSettled(<DispatcherView />);
    await act(async () => { fireEvent.click(await waitFor(() => screen.getByTestId('open-settings-button'))); });
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsSubPage: 'dispatcher', dispatcherOpen: false });
    expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
  });

  it('has no Orchestrate or Helpers cards, though its folder resolves', async () => {
    let result!: { current: ReturnType<typeof useOrchestrationCards> };
    await act(async () => {
      ({ result } = renderHook(() => useOrchestrationCards(dispatcher(), 'dispatcher-dir')));
    });
    expect(result.current).toMatchObject({ orchestrationPath: undefined, showOrchestrate: false, showHelpers: false });
  });

  it('says it is loading until the agent is in the store', async () => {
    await act(async () => { useAgentStore.setState({ agents: {} }); });
    await renderSettled(<DispatcherView />);
    expect(screen.getByRole('status').textContent).toBe('Loading the Dispatcher');
  });

  it('shows a failed load with Retry instead of loading for good (#2557)', async () => {
    await act(async () => { useAgentStore.setState({ agents: {} }); });
    useDispatcherStore.getState().setLoadError('disk unavailable');
    await renderSettled(<DispatcherView />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toBe('Couldn’t load the Dispatcher. disk unavailable');
    expect(alert.className).toContain('text-ctp-error');
    const before = useDispatcherStore.getState().loadAttempt;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(useDispatcherStore.getState()).toMatchObject({ loadError: null, loadAttempt: before + 1 });
    expect(screen.getByRole('status').textContent).toBe('Loading the Dispatcher');
  });
});

describe('DispatcherView on a follower (#3352)', () => {
  const LEAD = {
    available: true, role: 'follower' as const, following: true, tookBack: false,
    lead: { machine: 'laptop', name: 'Laptop', self: false, online: true },
    choices: [], confirmedBy: [], waitingOn: [], clearedFor: null, changedByName: null, changedAt: '2026-11-13T10:00:00.000Z',
    leadLastSeen: null, outbox: { waiting: 0, oldestAt: null, expired: 0, failed: null }, localNews: { count: 0, needsUser: false },
  };
  afterEach(async () => {
    cleanup();
    const { _resetLeadStoreForTesting } = await import('./leadStore');
    _resetLeadStoreForTesting();
    const { useAnnexClientStore } = await import('../../stores/annexClientStore');
    useAnnexClientStore.setState({ satellites: [] });
  });

  it('switches an already selected remote chat to the follower view when it becomes the lead', async () => {
    const { useLeadStore } = await import('./leadStore');
    const { useAnnexClientStore } = await import('../../stores/annexClientStore');
    const remote = dispatcher({ id: 'remote||sat-laptop||lead-chat', projectId: 'remote||sat-laptop||__dispatcher__', name: 'Rosie', status: 'running' });
    await act(async () => { useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: remote } }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'sat-laptop', alias: 'Laptop', fingerprint: 'LAPTOP', state: 'connected', snapshot: { dispatcher: { agent: { ...remote, id: 'lead-chat', projectId: DISPATCHER_PROJECT_ID } } } }] } as never); });
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    useRemoteDispatcherSelection.getState().select('laptop');
    await act(async () => { useLeadStore.setState({ state: { ...LEAD, following: false } }); });
    const getLead = vi.spyOn(window.clubhouse.dispatcher, 'getLead').mockImplementation(async () => useLeadStore.getState().state!);
    await renderSettled(<DispatcherView />);
    expect(screen.getByTestId('runtime-pane')).toHaveTextContent(remote.id);
    act(() => useLeadStore.setState({ state: LEAD }));
    expect(screen.getByTestId('follower-heading')).toHaveTextContent('Following Rosie on Laptop');
    expect(screen.getByTestId('follower-take-back')).toBeInTheDocument();
    expect(screen.getByTestId('follower-earlier-toggle')).toBeInTheDocument();
    act(() => useAnnexClientStore.setState((state) => ({ satellites: state.satellites.map((sat) => ({ ...sat, state: 'disconnected' as const, snapshot: null })) })));
    expect(screen.getByTestId('follower-offline-input')).toBeInTheDocument();
    getLead.mockRestore();
  });

  it('shows the lead’s chat while following, and this computer’s own again after Take back', async () => {
    const { useLeadStore } = await import('./leadStore');
    const { useAnnexClientStore } = await import('../../stores/annexClientStore');
    await act(async () => { useAgentStore.setState({ agents: { disp: dispatcher({ status: 'running' }) } }); });
    await act(async () => { useAnnexClientStore.setState({ satellites: [{
      id: 'sat-laptop', alias: 'Laptop', icon: 'computer', color: 'indigo', fingerprint: 'LAPTOP', state: 'connected', host: 'h', mainPort: 1, pairingPort: 2, lastError: null,
      // Taken while it slept: no executionMode, which a Dispatcher's chat still runs in.
      snapshot: { dispatcher: { agent: { id: 'lead-chat', projectId: DISPATCHER_PROJECT_ID, name: 'Rosie', kind: 'durable', status: 'running', executionMode: null } } },
    }] } as never); });
    await act(async () => { useLeadStore.setState({ state: LEAD }); });
    // The first reader subscribes; main answers with whatever the test has set.
    const getLead = window.clubhouse.dispatcher.getLead;
    window.clubhouse.dispatcher.getLead = async () => useLeadStore.getState().state!;
    await renderSettled(<DispatcherView />);
    await act(async () => {});
    expect(screen.getByTestId('follower-heading').textContent).toBe('Following Rosie on Laptop');
    expect(screen.getByTestId('runtime-pane').textContent).toBe('remote||sat-laptop||lead-chat');
    act(() => useRemoteDispatcherSelection.getState().select(null, true));
    expect(screen.getByTestId('follower-heading')).toHaveTextContent('earlier chat');
    expect(screen.queryByTestId('runtime-pane')).toBeNull();
    act(() => useRemoteDispatcherSelection.getState().select(null));
    expect(screen.getByTestId('runtime-pane').textContent).toBe('remote||sat-laptop||lead-chat');
    act(() => useLeadStore.setState({ state: { ...LEAD, following: false, tookBack: true } }));
    expect(screen.queryByTestId('follower-dispatcher-view')).toBeNull();
    expect(screen.getByTestId('runtime-pane').textContent).toBe('disp');
    window.clubhouse.dispatcher.getLead = getLead;
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
