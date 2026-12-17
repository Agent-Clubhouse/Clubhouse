import { typePrompt } from './prompt-editor.testing';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import { useChatStore } from '../../../stores/chatStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useToastStore } from '../../../stores/toastStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { useAgentStore } from '../../../stores/agentStore';
import { AgentRuntimePane, useAgentRuntimeInfo, resetChatFlagCache, switchAgentRuntime } from './AgentRuntimePane';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';
import { CHAT_CONTRACT_VERSION, MINIMAL_CHAT_CAPABILITIES, type ChatEvent } from '../../../../shared/chat';

const agent: Agent = {
  id: FIXTURE_AGENT_ID,
  projectId: 'proj-1',
  name: 'gallant-swift',
  kind: 'durable',
  status: 'running',
  color: 'emerald',
  orchestrator: 'codex-cli',
};

const terminal = <div data-testid="fake-terminal">terminal</div>;
let api = window.clubhouse;
// The renderer setup installs a fresh bridge before each test; follow it.
beforeEach(() => { api = window.clubhouse; });

function setFlag(on: boolean, eligible = true) {
  api.app.getExperimentalSettings = vi.fn(async () => ({ chat: on })) as typeof api.app.getExperimentalSettings;
  api.app.isPreviewEligible = vi.fn(async () => eligible);
}

function setRuntime(chat: boolean, chatAvailable: boolean) {
  api.chat.getAgentRuntime = vi.fn(async () => ({ chat, chatAvailable }));
}

describe('AgentRuntimePane', () => {
  beforeEach(() => {
    resetChatFlagCache();
    useChatStore.setState({ agents: {}, loading: {}, loaded: {}, live: {} });
    useAgentStore.setState({ agentDetailedStatus: {} });
    useRemoteProjectStore.setState({ remoteAgents: {}, remoteAgentDetailedStatus: {} });
    useToastStore.setState({ toasts: [] });
    Object.assign(api.agent, { switchRuntime: vi.fn(async (_projectId: string, id: string, runtime: 'chat' | 'terminal') => ({ version: 1, agentId: id, runtime, sessionId: 'native-1', resumed: true })) });
    Object.assign(api.annexClient, { runtimeInfo: vi.fn().mockRejectedValue(new Error('404')), runtimeSwitch: vi.fn() });
    api.chat.readTranscript = vi.fn(async () => []);
    useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'Clubhouse', path: '/work/clubhouse' }] } as never);
  });

  it('shows an agent still live in chat with the flag off, as a window opened after Chat went off', async () => {
    setFlag(false);
    setRuntime(true, false);
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    expect(await screen.findByTestId('chat-view')).toBeInTheDocument();
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
  });

  it('renders the terminal under the pane toolbar with the flag off, with no Chat to switch to', async () => {
    setFlag(false);
    setRuntime(false, false);
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
    expect(screen.getByTestId('terminal-pane-bar')).toBeInTheDocument();
    expect(screen.getByTestId('agent-details-toggle')).toBeInTheDocument();
    // No Chat to switch to: the switch is CLI, with the Changes review beside it.
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Terminal']);
    expect(screen.getByTestId('view-changes')).toBeInTheDocument();
  });

  it('offers no Chat switch when main says none is available, so nothing can write over a saved CLI choice', async () => {
    setFlag(true);
    setRuntime(false, false);
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('fake-terminal');
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalled());
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Terminal']);
    expect(screen.queryByRole('radio', { name: 'Chat' })).not.toBeInTheDocument();
  });

  it('renders the terminal alone outside the main pane', async () => {
    setFlag(false);
    setRuntime(false, false);
    const { container } = render(<AgentRuntimePane agent={agent} terminal={terminal} canSwitch={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(container.firstChild).toBe(screen.getByTestId('fake-terminal'));
  });

  it('asks main for the runtime with the flag missing, in any build', async () => {
    api.app.getExperimentalSettings = vi.fn(async () => ({})) as typeof api.app.getExperimentalSettings;
    api.app.isPreviewEligible = vi.fn(async () => false);
    setRuntime(true, true);
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalled());
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
  });

  it('shows ChatView for an agent running in chat', async () => {
    setFlag(true);
    setRuntime(true, true);
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('chat-view');
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    expect(api.chat.getAgentRuntime).toHaveBeenCalledWith(FIXTURE_AGENT_ID, 'codex-cli', { projectPath: '/work/clubhouse', starting: false });
  });

  describe('an agent on another desktop (#2390)', () => {
    const SAT = Array.from({ length: 16 }, () => 'ab').join(':');
    const remote: Agent = { ...agent, id: `remote||${SAT}||durable_chat`, projectId: `remote||${SAT}||proj-1` };

    beforeEach(async () => {
      const { useAnnexClientStore } = await import('../../../stores/annexClientStore');
      useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio' }] } as never);
      Object.assign(api.annexClient, { chatPage: vi.fn(async () => ({ events: chatFixture('codex', 'conversation').map((e) => ({ ...e, agentId: 'durable_chat' })), state: 'idle' })) });
      api.chat.getAgentRuntime = vi.fn(async () => ({ chat: false, chatAvailable: false }));
    });

    it('shows its chat, read from that desktop, naming it, with nothing read from this machine', async () => {
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'chat' }} terminal={terminal} />);
      await screen.findByTestId('chat-view');
      expect(screen.getByTestId('chat-remote-machine')).toHaveTextContent('On Studio');
      expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
      await waitFor(() => expect(api.annexClient.chatPage).toHaveBeenCalledWith(SAT, 'durable_chat', expect.anything()));
      expect(api.chat.getAgentRuntime).not.toHaveBeenCalled();
      expect(api.chat.readTranscript).not.toHaveBeenCalled();
      // No History (it reads this machine's transcripts).
      expect(screen.queryByRole('button', { name: 'History' })).not.toBeInTheDocument();
    });

    const runtimeInfo = (runtime: 'chat' | 'terminal', chatAvailable = true, switchAvailable = true) => ({ version: 1 as const, agentId: 'durable_chat', runtime, chat: runtime === 'chat', chatAvailable, switchAvailable, nextRuntime: runtime, sessionId: 'host-session', running: true });
    const connect = async () => {
      const { useAnnexClientStore } = await import('../../../stores/annexClientStore');
      useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio', state: 'connected' }] } as never);
      useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: { ...remote, executionMode: 'pty' } } });
    };

    it('opens an Antigravity ACP conversation and sends through the generic Annex path', async () => {
      await connect();
      const agy = { ...remote, orchestrator: 'antigravity-cli', executionMode: 'chat' as const };
      useRemoteProjectStore.setState({ remoteAgents: { [agy.id]: agy } });
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('chat', true, false));
      const event = (seq: number, type: string, data: unknown) => ({ v: 2, agentId: 'durable_chat', sessionId: 'agy-chat', seq, ts: seq, type, data, ...(seq > 1 && { turnId: 'agy-turn' }) }) as ChatEvent;
      const events = [
        event(1, 'session_started', { driver: 'antigravity_acp', provider: 'antigravity-cli', cwd: '/host/agent', resumed: false, model: 'fixture', level: 'ask', capabilities: MINIMAL_CHAT_CAPABILITIES }),
        event(2, 'turn_started', { trigger: 'prompt' }),
        event(3, 'user_message', { messageId: 'u1', source: 'user', delivery: 'prompt', content: [{ type: 'text', text: 'Earlier question' }] }),
        event(4, 'agent_message', { messageId: 'a1', text: 'Recorded Antigravity reply' }),
        event(5, 'turn_ended', { stopReason: 'end_turn' }),
      ];
      vi.mocked(api.annexClient.chatPage).mockResolvedValue({ sessionId: 'agy-chat', events, state: 'idle', readOnly: false });
      const command = vi.fn(async () => ({ status: 'completed', result: { delivery: 'prompt', messageId: 'sent' } }));
      api.annexClient.chatCommand = command;
      const localSend = vi.spyOn(api.chat, 'sendMessage');
      render(<AgentRuntimePane agent={agy} terminal={terminal} />);
      await waitFor(() => expect(screen.getByTestId('chat-stream')).toHaveTextContent('Recorded Antigravity reply'));
      typePrompt(screen.getByLabelText('Message'), 'Continue the conversation');
      await act(async () => { fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' }); });
      await waitFor(() => expect(command).toHaveBeenCalledWith(SAT, { type: 'chat.send', agentId: 'durable_chat', sessionId: 'agy-chat', text: 'Continue the conversation', delivery: 'auto' }));
      expect(api.chat.readTranscript).not.toHaveBeenCalled();
      expect(localSend).not.toHaveBeenCalled();
      expect(screen.queryByText(/Transcript not available/)).not.toBeInTheDocument();
    });

    it('keeps the remote Antigravity CLI screen visible and explains transcript availability', async () => {
      await connect();
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal', true, false));
      render(<AgentRuntimePane agent={{ ...remote, orchestrator: 'antigravity-cli', executionMode: 'pty' }} terminal={terminal} />);
      expect(await screen.findByText(/Transcript not available for Antigravity CLI view/)).toBeInTheDocument();
      expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
      expect(api.annexClient.chatPage).not.toHaveBeenCalled();
      expect(api.chat.readTranscript).not.toHaveBeenCalled();
    });

    it('uses host runtime and switching capability when this controller Chat flag is off', async () => {
      setFlag(false);
      await connect();
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('chat'));
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' }} terminal={terminal} />);
      await screen.findByTestId('chat-view');
      expect(screen.getByRole('radio', { name: 'Terminal' })).toBeInTheDocument();
      expect(api.chat.getAgentRuntime).not.toHaveBeenCalled();
      expect(api.annexClient.runtimeInfo).toHaveBeenCalledWith(SAT, 'durable_chat');
    });

    it('does not offer entry to Chat when the host says Chat is unavailable, even with controller Chat enabled', async () => {
      setFlag(true); await connect();
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal', false));
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' }} terminal={terminal} />);
      await waitFor(() => expect(api.annexClient.runtimeInfo).toHaveBeenCalled());
      expect(screen.queryByRole('radio', { name: 'Chat' })).not.toBeInTheDocument();
      expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
    });

    it('keeps older-host Chat visible but hides switching after an unavailable runtime route', async () => {
      setFlag(false); await connect();
      vi.mocked(api.annexClient.runtimeInfo).mockRejectedValue(new Error('404 runtime route unavailable'));
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'chat' }} terminal={terminal} />);
      await screen.findByTestId('chat-view');
      expect(screen.queryByRole('radio', { name: 'Terminal' })).not.toBeInTheDocument();
      expect(api.chat.getAgentRuntime).not.toHaveBeenCalled();
    });

    it('debounces same-connection snapshot and status bursts into one host read', async () => {
      await connect();
      const { useAnnexClientStore } = await import('../../../stores/annexClientStore');
      vi.useFakeTimers();
      const view = renderHook(({ status }: { status: Agent['status'] }) => useAgentRuntimeInfo({ ...remote, executionMode: 'pty', status }, false), { initialProps: { status: 'running' } });
      try {
        vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal'));
        await act(async () => { await Promise.resolve(); });
        expect(api.annexClient.runtimeInfo).toHaveBeenCalledOnce();
        const refresh = (receipt: string) => act(() => useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio', state: 'connected', snapshotReceipt: receipt }] as never }));
        refresh('one');
        await act(async () => vi.advanceTimersByTimeAsync(40));
        refresh('two');
        view.rerender({ status: 'error' });
        await act(async () => vi.advanceTimersByTimeAsync(99));
        expect(api.annexClient.runtimeInfo).toHaveBeenCalledOnce();
        expect(view.result.current?.switchAvailable).toBe(false);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(api.annexClient.runtimeInfo).toHaveBeenCalledTimes(2);
        expect(view.result.current?.hostRuntimeKnown).toBe(true);
        expect(view.result.current?.switchAvailable).toBe(true);
      } finally { view.unmount(); vi.useRealTimers(); }
    });

    it('immediately refreshes a new connection and ignores the previous debounced read after it completes', async () => {
      await connect();
      const { useAnnexClientStore } = await import('../../../stores/annexClientStore');
      vi.useFakeTimers();
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal'));
      const view = renderHook(() => useAgentRuntimeInfo({ ...remote, executionMode: 'pty' }, false));
      try {
        await act(async () => { await Promise.resolve(); });
        let oldRead!: (value: ReturnType<typeof runtimeInfo>) => void;
        vi.mocked(api.annexClient.runtimeInfo).mockImplementationOnce(() => new Promise((resolve) => { oldRead = resolve; })).mockResolvedValueOnce(runtimeInfo('terminal', false, false));
        act(() => useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio', state: 'connected', snapshotReceipt: 'refresh' }] as never }));
        await act(async () => vi.advanceTimersByTimeAsync(100));
        expect(api.annexClient.runtimeInfo).toHaveBeenCalledTimes(2);
        act(() => useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio', state: 'connected', connectionGeneration: 2, snapshotReceipt: 'new-connection' }] as never }));
        await act(async () => { await Promise.resolve(); });
        expect(api.annexClient.runtimeInfo).toHaveBeenCalledTimes(3);
        expect(view.result.current?.chatAvailable).toBe(false);
        await act(async () => oldRead(runtimeInfo('chat')));
        expect(view.result.current?.chat).toBe(false);
        expect(view.result.current?.chatAvailable).toBe(false);
      } finally { view.unmount(); vi.useRealTimers(); }
    });

    it('withdraws cached switch capability when the host connection changes to an older runtime route', async () => {
      setFlag(false); await connect();
      const { useAnnexClientStore } = await import('../../../stores/annexClientStore');
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal'));
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' }} terminal={terminal} />);
      expect(await screen.findByRole('radio', { name: 'Chat' })).toBeInTheDocument();
      vi.mocked(api.annexClient.runtimeInfo).mockRejectedValue(new Error('404 runtime route unavailable'));
      act(() => useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio', state: 'disconnected', connectionGeneration: 1 }] } as never));
      expect(screen.queryByRole('radio', { name: 'Chat' })).not.toBeInTheDocument();
      act(() => useAnnexClientStore.setState({ satellites: [{ id: SAT, alias: 'Studio', state: 'connected', connectionGeneration: 2 }] } as never));
      await waitFor(() => expect(api.annexClient.runtimeInfo).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole('radio', { name: 'Chat' })).not.toBeInTheDocument();
    });

    it('waits for host confirmation before following the new runtime and updating remote state', async () => {
      setFlag(false); await connect();
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal'));
      let complete!: (value: { version: 1; agentId: string; runtime: 'chat'; sessionId: string; resumed: boolean }) => void;
      vi.mocked(api.annexClient.runtimeSwitch).mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' }} terminal={terminal} />);
      fireEvent.click(await screen.findByRole('radio', { name: 'Chat' }));
      expect(api.annexClient.runtimeSwitch).toHaveBeenCalledWith(SAT, 'durable_chat', 'chat', 'terminal');
      expect(useRemoteProjectStore.getState().remoteAgents[remote.id].executionMode).toBe('pty');
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('chat'));
      await act(async () => { complete({ version: 1, agentId: 'durable_chat', runtime: 'chat', sessionId: 'host-session', resumed: true }); });
      expect(await screen.findByTestId('chat-view')).toBeInTheDocument();
      expect(useRemoteProjectStore.getState().remoteAgents[remote.id].executionMode).toBe('chat');
      expect(api.agent.switchRuntime).not.toHaveBeenCalled();
    });

    it('shows host refusal and retains the confirmed terminal runtime', async () => {
      setFlag(true); await connect();
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal'));
      vi.mocked(api.annexClient.runtimeSwitch).mockRejectedValue(new Error('The host runtime changed'));
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' }} terminal={terminal} />);
      fireEvent.click(await screen.findByRole('radio', { name: 'Chat' }));
      await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('The host runtime changed'));
      expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
      expect(useRemoteProjectStore.getState().remoteAgents[remote.id].executionMode).toBe('pty');
      expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
    });

    it('rejects a result for a different agent without changing the remote runtime', async () => {
      await connect();
      vi.mocked(api.annexClient.runtimeSwitch).mockResolvedValue({ version: 1, agentId: 'other-agent', runtime: 'chat', sessionId: 'other-session', resumed: true });
      await expect(switchAgentRuntime({ ...remote, executionMode: 'pty' }, 'chat')).rejects.toThrow('did not confirm');
      expect(useRemoteProjectStore.getState().remoteAgents[remote.id].executionMode).toBe('pty');
    });

    it('requires a human interrupt confirmation for a busy remote terminal', async () => {
      setFlag(false); await connect();
      useRemoteProjectStore.setState({ remoteAgentDetailedStatus: { [remote.id]: { state: 'working', message: '', timestamp: 1 } } });
      vi.mocked(api.annexClient.runtimeInfo).mockResolvedValue(runtimeInfo('terminal'));
      vi.mocked(api.annexClient.runtimeSwitch).mockResolvedValue({ version: 1, agentId: 'durable_chat', runtime: 'chat', sessionId: 'host-session', resumed: true });
      render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' }} terminal={terminal} />);
      fireEvent.click(await screen.findByRole('radio', { name: 'Chat' }));
      expect(await screen.findByText('Interrupt and switch?')).toBeInTheDocument();
      expect(api.annexClient.runtimeSwitch).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
      await waitFor(() => expect(api.annexClient.runtimeSwitch).toHaveBeenCalledWith(SAT, 'durable_chat', 'chat', 'terminal'));
    });

    it('keeps the terminal for one running in a terminal, or from a satellite that doesn\'t say', () => {
      const { unmount } = render(<AgentRuntimePane agent={{ ...remote, executionMode: 'pty' } as Agent} terminal={terminal} />);
      expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
      unmount();
      render(<AgentRuntimePane agent={remote} terminal={terminal} />);
      expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
    });
  });

  describe('waking (#2206)', () => {
    const waking: Agent = { ...agent, status: 'waking' };

    it('shows the pending view, not the terminal, while a chat agent wakes', async () => {
      setFlag(true);
      // Main: it will use chat, but no chat runtime runs it yet.
      api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: false, chatAvailable: true }));
      render(<AgentRuntimePane agent={waking} terminal={terminal} />);
      await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalledWith(FIXTURE_AGENT_ID, 'codex-cli', { projectPath: '/work/clubhouse', starting: true }));
      expect(await screen.findByText('Connecting to gallant-swift…')).toBeInTheDocument();
      expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
      expect(screen.queryByTestId('terminal-runtime-bar')).not.toBeInTheDocument();
      expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
      // Starting into chat isn't running in chat: status surfaces don't overlay chat state yet.
      expect(useChatStore.getState().live[FIXTURE_AGENT_ID]).toBe(false);
    });

    it('shows ChatView once the chat runtime runs, and the terminal when the chat start fell back', async () => {
      setFlag(true);
      api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: false, chatAvailable: true }));
      api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
      const { rerender } = render(<AgentRuntimePane agent={waking} terminal={terminal} />);
      await screen.findByTestId('agent-runtime-pending');

      api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true }));
      rerender(<AgentRuntimePane agent={{ ...agent, status: 'running' }} terminal={terminal} />);
      await screen.findByTestId('chat-view');
      expect(useChatStore.getState().live[FIXTURE_AGENT_ID]).toBe(true);

      // A driver failure falls back to the terminal: the status change refetches and the terminal shows.
      api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: false, chatAvailable: true }));
      rerender(<AgentRuntimePane agent={{ ...agent, status: 'spawning' }} terminal={terminal} />);
      await screen.findByTestId('agent-runtime-pending');
      api.chat.getAgentRuntime = vi.fn(async () => ({ chat: false, live: false, chatAvailable: true }));
      rerender(<AgentRuntimePane agent={{ ...agent, status: 'running' }} terminal={terminal} />);
      await screen.findByTestId('fake-terminal');
      expect(screen.getByTestId('terminal-runtime-bar')).toBeInTheDocument();
    });

    it('shows the terminal while a terminal agent wakes', async () => {
      setFlag(true);
      setRuntime(false, true);
      render(<AgentRuntimePane agent={waking} terminal={terminal} />);
      await screen.findByTestId('fake-terminal');
      // The first terminal shown already has the switch: no plain terminal from before the flag loaded.
      expect(screen.getByTestId('terminal-runtime-bar')).toBeInTheDocument();
      expect(screen.queryByTestId('agent-runtime-pending')).not.toBeInTheDocument();
    });

    it("doesn't show the terminal answer from before the wake while waking", async () => {
      setFlag(true);
      setRuntime(false, true);
      const { unmount } = render(<AgentRuntimePane agent={{ ...agent, status: 'running' }} terminal={terminal} />);
      await screen.findByTestId('fake-terminal');
      unmount();

      api.chat.getAgentRuntime = vi.fn(() => new Promise(() => {}));
      render(<AgentRuntimePane agent={waking} terminal={terminal} />);
      expect(screen.getByTestId('agent-runtime-pending')).toBeInTheDocument();
      expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    });
  });

  it('offers the switch over the terminal only when the provider has a chat driver', async () => {
    setFlag(true);
    setRuntime(false, false);
    const { unmount } = render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalled());
    expect(screen.queryByTestId('terminal-runtime-bar')).not.toBeInTheDocument();
    unmount();

    setRuntime(false, true);
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('terminal-runtime-bar');
    expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
  });

  it('hides the switch in both runtimes when switching is left to the main pane', async () => {
    setFlag(true);
    setRuntime(true, true);
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
    const { unmount } = render(<AgentRuntimePane agent={agent} terminal={terminal} canSwitch={false} context="popout" />);
    await screen.findByTestId('chat-view');
    expect(screen.queryByTestId('runtime-switch')).not.toBeInTheDocument();
    unmount();

    setRuntime(false, true);
    const { container } = render(<AgentRuntimePane agent={agent} terminal={terminal} canSwitch={false} />);
    await waitFor(() => expect(container.firstChild).toBe(screen.queryByTestId('fake-terminal')));
    expect(screen.queryByTestId('terminal-runtime-bar')).not.toBeInTheDocument();
  });

  it('shows a neutral placeholder, not the terminal, until the flag and runtime are known', async () => {
    let answer!: (v: { chat: boolean; chatAvailable: boolean }) => void;
    setFlag(true);
    api.chat.getAgentRuntime = vi.fn(() => new Promise((r) => { answer = r; }));
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    expect(screen.getByTestId('agent-runtime-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalled());
    await act(async () => { answer({ chat: true, chatAvailable: true }); });
    await screen.findByTestId('chat-view');
    expect(screen.queryByTestId('agent-runtime-pending')).not.toBeInTheDocument();
  });

  it('says it is connecting when the runtime takes a while to answer', async () => {
    setFlag(true);
    api.chat.getAgentRuntime = vi.fn(() => new Promise(() => {}));
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    // Blank at first, so a fast answer doesn't flash text.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(await screen.findByText('Connecting to gallant-swift…')).toBeInTheDocument();
    // Still unknown after the flag loads: no terminal in the meantime.
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    expect(screen.getByTestId('agent-runtime-pending')).toHaveAttribute('aria-busy', 'true');
  });

  it('renders quick agents\' terminals from the first paint, even before the flag loads', () => {
    setFlag(true);
    render(<AgentRuntimePane agent={{ ...agent, kind: 'quick' }} terminal={terminal} />);
    expect(screen.getByTestId('fake-terminal')).toBeInTheDocument();
  });

  it('never offers chat for quick agents', async () => {
    setFlag(true);
    setRuntime(false, true);
    render(<AgentRuntimePane agent={{ ...agent, kind: 'quick' }} terminal={terminal} />);
    await act(async () => { await Promise.resolve(); });
    expect(api.chat.getAgentRuntime).not.toHaveBeenCalled();
    expect(screen.queryByTestId('terminal-runtime-bar')).not.toBeInTheDocument();
  });

  it('switches an idle chat agent to the terminal, resuming its session', async () => {
    setFlag(true);
    setRuntime(true, true);
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
    const updateDurableConfig = vi.fn();
    api.agent.updateDurableConfig = updateDurableConfig as typeof api.agent.updateDurableConfig;
    const killAgent = vi.fn();
    const spawnDurableAgent = vi.fn();
    useAgentStore.setState({ killAgent, spawnDurableAgent } as never);

    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('chat-turn-footer');
    fireEvent.click(screen.getByRole('radio', { name: 'Terminal' }));
    await waitFor(() => expect(api.agent.switchRuntime).toHaveBeenCalledWith('proj-1', FIXTURE_AGENT_ID, 'terminal'));
    expect(updateDurableConfig).not.toHaveBeenCalled();
    expect(killAgent).not.toHaveBeenCalled();
    expect(spawnDurableAgent).not.toHaveBeenCalled();
  });

  it('asks before switching during a turn', async () => {
    setFlag(true);
    setRuntime(true, true);
    api.chat.readTranscript = vi.fn(async () => chatFixture('claude', 'steer'));
    const killAgent = vi.fn(async () => {});
    useAgentStore.setState({ killAgent, spawnDurableAgent: vi.fn(async () => FIXTURE_AGENT_ID) } as never);
    api.agent.getDurableConfig = vi.fn(async () => ({ id: FIXTURE_AGENT_ID })) as unknown as typeof api.agent.getDurableConfig;

    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('chat-queue');
    fireEvent.click(screen.getByRole('radio', { name: 'Terminal' }));
    expect(await screen.findByText('Interrupt and switch?')).toBeInTheDocument();
    expect(killAgent).not.toHaveBeenCalled();
    expect(api.agent.switchRuntime).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(api.agent.switchRuntime).toHaveBeenCalledWith('proj-1', FIXTURE_AGENT_ID, 'terminal'));
    expect(killAgent).not.toHaveBeenCalled();
  });

  it('asks before switching a busy terminal agent to chat', async () => {
    setFlag(true);
    setRuntime(false, true);
    const killAgent = vi.fn(async () => {});
    useAgentStore.setState({ killAgent, agentDetailedStatus: { [FIXTURE_AGENT_ID]: { state: 'working', message: '', timestamp: 1 } } } as never);
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('terminal-runtime-bar');
    fireEvent.click(screen.getByRole('radio', { name: 'Chat' }));
    expect(await screen.findByText('Interrupt and switch?')).toBeInTheDocument();
    expect(killAgent).not.toHaveBeenCalled();
  });

  it('remounts straight into the last known runtime instead of flashing the terminal', async () => {
    setFlag(true);
    setRuntime(true, true);
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
    const first = render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('chat-view');
    first.unmount();

    api.chat.getAgentRuntime = vi.fn(() => new Promise(() => {}));
    render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    await screen.findByTestId('chat-view');
  });

  it('does not show one agent\'s runtime for another', async () => {
    setFlag(true);
    setRuntime(true, true);
    api.chat.readTranscript = vi.fn(async () => []);
    const first = render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('chat-view');
    first.unmount();

    api.chat.getAgentRuntime = vi.fn(() => new Promise(() => {}));
    render(<AgentRuntimePane agent={{ ...agent, id: 'other-agent' }} terminal={terminal} />);
    await act(async () => { await Promise.resolve(); });
    // Unknown for this agent: neither its terminal nor the first agent's chat.
    expect(screen.getByTestId('agent-runtime-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
  });
});

describe('switchAgentRuntime host policy verification', () => {
  it('lets the main primitive refuse unreadable policy without renderer writes or restart', async () => {
    useProjectStore.setState({ projects: [{ id: 'proj-1', path: '/work/clubhouse' }] } as never);
    Object.assign(api.agent, { switchRuntime: vi.fn().mockRejectedValue(new Error('Cannot verify saved policy')) });
    api.agent.getDurableConfig = vi.fn();
    api.agent.updateDurableConfig = vi.fn();
    const killAgent = vi.fn();
    const spawnDurableAgent = vi.fn();
    useAgentStore.setState({ killAgent, spawnDurableAgent } as never);
    await expect(switchAgentRuntime(agent, 'chat')).rejects.toThrow('Cannot verify saved policy');
    expect(api.agent.switchRuntime).toHaveBeenCalledWith('proj-1', agent.id, 'chat');
    expect(api.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(api.agent.updateDurableConfig).not.toHaveBeenCalled();
    expect(killAgent).not.toHaveBeenCalled();
    expect(spawnDurableAgent).not.toHaveBeenCalled();
  });
});

describe('switchAgentRuntime breadcrumbs (#2098)', () => {
  it('notes the switch and its failure for feedback reports, with the mode only', async () => {
    useProjectStore.setState({ projects: [] } as never);
    const record = vi.spyOn(window.clubhouse.feedback, 'recordBreadcrumb');
    await expect(switchAgentRuntime(agent, 'chat')).rejects.toThrow('Project not found');
    expect(record.mock.calls.map(([c]) => c)).toEqual([
      { kind: 'event', code: 'runtime.switch.chat' },
      { kind: 'error', code: 'runtime.switch_failed.chat' },
    ]);
    record.mockRestore();
  });
});

describe('/clear swapping the chat session (#2218)', () => {
  const NEW_SESSION = 'session-after-clear';
  let seq = 0;

  function emit(type: ChatEvent['type'], data: unknown) {
    act(() => {
      useChatStore.getState().applyEvent({
        v: CHAT_CONTRACT_VERSION, agentId: FIXTURE_AGENT_ID, sessionId: NEW_SESSION, seq: ++seq, ts: Date.now(), type, data,
      } as ChatEvent);
    });
  }

  /** What clearContext emits after the old session closes, in order. */
  const clearNotice = () => emit('notice', { level: 'info', code: 'context_cleared', message: 'Started a new session.' });
  function newSessionOpens() {
    emit('session_state', { state: 'starting' });
    emit('session_started', { driver: 'codex-app-server', provider: 'codex-cli', cwd: '/work/clubhouse', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES });
    emit('session_state', { state: 'idle' });
  }

  async function mountInChat() {
    setFlag(true);
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true }));
    api.chat.readTranscript = vi.fn(async () => chatFixture('codex', 'conversation'));
    const view = render(<AgentRuntimePane agent={agent} terminal={terminal} />);
    await screen.findByTestId('chat-view');
    return view;
  }

  beforeEach(() => {
    seq = 0;
    resetChatFlagCache();
    useChatStore.setState({ agents: {}, loading: {}, loaded: {}, live: {} });
    useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'Clubhouse', path: '/work/clubhouse' }] } as never);
  });

  it('returns to ChatView without a remount when main answered "not chat" before the new session opened', async () => {
    await mountInChat();
    // Mid-clear: the old session is closed and the new one isn't open yet.
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: false, live: false, chatAvailable: true }));
    clearNotice();
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalledTimes(1));
    // The stuck state from the report: the terminal pane for a chat agent.
    await screen.findByTestId('fake-terminal');

    // The swap completes; main now answers chat.
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true }));
    newSessionOpens();
    await screen.findByTestId('chat-view');
    expect(api.chat.getAgentRuntime).toHaveBeenCalled();
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    expect(useChatStore.getState().live[FIXTURE_AGENT_ID]).toBe(true);
  });

  it('never shows the terminal when the "not chat" answer arrives after the new session opened', async () => {
    await mountInChat();
    let answer!: (info: { chat: boolean; live: boolean; chatAvailable: boolean }) => void;
    api.chat.getAgentRuntime = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    clearNotice();
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalledTimes(1));
    newSessionOpens();

    // The answer from mid-clear lands last. It's older than the events, so it's asked again.
    const stale = api.chat.getAgentRuntime;
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true }));
    await act(async () => { answer({ chat: false, live: false, chatAvailable: true }); });
    await waitFor(() => expect(api.chat.getAgentRuntime).toHaveBeenCalledTimes(1));
    expect(stale).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('chat-view')).toBeInTheDocument();
    expect(screen.queryByTestId('fake-terminal')).not.toBeInTheDocument();
    expect(useChatStore.getState().live[FIXTURE_AGENT_ID]).toBe(true);
  });

  it('still settles on the terminal when chat really ended, without asking again', async () => {
    const { rerender } = await mountInChat();
    // Switched to the terminal: the chat session ends, then the restart answers terminal.
    api.chat.getAgentRuntime = vi.fn(async () => ({ chat: false, live: false, chatAvailable: true }));
    emit('session_ended', { reason: 'stopped', exitCode: 0 });
    rerender(<AgentRuntimePane agent={{ ...agent, status: 'sleeping' }} terminal={terminal} />);
    await screen.findByTestId('fake-terminal');
    await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(api.chat.getAgentRuntime).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('chat-view')).not.toBeInTheDocument();
  });
});
