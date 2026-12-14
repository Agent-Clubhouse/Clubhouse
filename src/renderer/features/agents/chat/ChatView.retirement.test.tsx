import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import { IPC } from '../../../../shared/ipc-channels';
import { createMockHostEvent, installTestHostEntryUrl } from '../../../../main/ipc/__test-utils__/mock-host-event';
import { captureDesktopChat, captureDesktopTerminal, setChatView } from '../../../../main/ipc/installation-chat-views';
import { chat } from '../../../../preload/chat';
import { useChatStore } from '../../../stores/chatStore';
import { ChatView } from './ChatView';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';

const host = vi.hoisted(() => ({
  fromWebContents: vi.fn(), runtime: vi.fn(),
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
}));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: host.fromWebContents }, ipcRenderer: host.ipcRenderer, webUtils: {} }));
vi.mock('../../../../main/services/agent-runtime', () => ({ getAgentRuntime: host.runtime }));
vi.mock('../../../../main/services/agent-runtime/checkpoint-tracker', () => ({ handleChatEventForCheckpoints: vi.fn() }));
vi.mock('../../../../main/services/log-service', () => ({ appLog: vi.fn() }));

const agent: Agent = {
  id: FIXTURE_AGENT_ID, projectId: 'proj-1', name: 'agent', kind: 'durable', status: 'running', color: 'emerald',
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useChatStore.getState().reset(agent.id);
});

it.each([
  'already scoped',
  'scoped after mount with a pending read',
  'failed first read with buffered live state',
  'unreadable history',
])('reconciles a missed retirement on leaving History (%s)', async scenario => {
  const events = chatFixture('claude', 'conversation');
  const running = events.slice(0, events.findIndex(e => e.type === 'turn_started') + 1);
  const sessionId = running[0].sessionId;
  let live = true;
  const runtime = {
    kind: 'chat', agentId: agent.id, getSessionId: () => sessionId, getRuntimeGeneration: () => 1, isRunning: () => live,
  };
  const origin = { agentId: agent.id, sessionId, generation: 1, isRuntime: (value: unknown) => value === runtime, stale: () => !live };
  host.runtime.mockReturnValue(runtime);
  installTestHostEntryUrl();
  const event = createMockHostEvent();
  const send = vi.spyOn(event.sender, 'send');
  host.fromWebContents.mockReturnValue({ webContents: event.sender, isDestroyed: () => false });
  // Use the real host hint and preload lifetime. Never force the refresh callback.
  host.ipcRenderer.invoke.mockImplementation(async (channel: string, id: string, token: number, mounted: boolean) => {
    if (channel !== IPC.CHAT.VIEW_MOUNT) throw new Error('Unexpected channel');
    return setChatView(event, id, token, mounted);
  });
  vi.spyOn(window.clubhouse.chat, 'mountView').mockImplementation(chat.chat.mountView);
  const lookup = vi.spyOn(window.clubhouse.chat, 'getAgentRuntime').mockImplementation(async () => ({ chat: live, chatAvailable: true }));
  vi.spyOn(window.clubhouse.chat, 'listSessions').mockResolvedValue([]);
  // The end record need not be on disk yet. Only a fresh runtime lookup can settle this transcript.
  const read = vi.spyOn(window.clubhouse.chat, 'readTranscript').mockResolvedValue(running);
  const current = () => useChatStore.getState().agents[agent.id];
  const pendingRead = scenario === 'scoped after mount with a pending read';
  const failedFirstRead = scenario === 'failed first read with buffered live state';
  let rejectFirst!: (error: Error) => void;
  if (failedFirstRead) {
    read.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
    send.mockImplementation((channel, payload) => {
      if (channel === IPC.CHAT.EVENT) useChatStore.getState().applyEvent(payload);
    });
  }
  if (!pendingRead) captureDesktopChat(origin);
  await act(async () => { render(<ChatView agent={agent} />); });
  expect(read).toHaveBeenCalledTimes(1);
  if (failedFirstRead) {
    const turn = running[running.length - 1];
    expect(turn.type).toBe('turn_started');
    act(() => { captureDesktopChat(origin)?.(turn); });
    expect(send).toHaveBeenCalledWith(IPC.CHAT.EVENT, turn);
    send.mockClear();
    expect(useChatStore.getState().loading[agent.id]).toBe(true);
    expect(current()).toBeUndefined();
    await act(async () => { rejectFirst(new Error('First read unavailable')); });
    const { loaded, loading, live } = useChatStore.getState();
    expect(loaded[agent.id]).toBeUndefined();
    expect(loading[agent.id]).toBeUndefined();
    expect(live[agent.id]).toBe(true);
  }
  expect(current().state).toBe('running');
  let finish: (() => Promise<void>) | undefined;
  if (pendingRead) {
    captureDesktopChat(origin)?.(running[running.length - 1]);
    expect(send).toHaveBeenCalledWith(IPC.CHAT.EVENT, running[running.length - 1]);
    send.mockClear();
    // A second read already sampled the live runtime. It must not block the
    // remount's reconciliation or overwrite it when it eventually resolves.
    let resolve!: () => void;
    read.mockImplementationOnce(() => new Promise(done => { resolve = () => done(running); }));
    act(() => {
      const pending = useChatStore.getState().loadTranscript(agent.id);
      finish = () => { resolve(); return pending; };
    });
  }

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'History' })); });
  expect(await screen.findByText('No saved sessions.')).toBeInTheDocument();
  live = false;
  const terminal = captureDesktopTerminal(origin);
  expect(terminal).toBeDefined();
  terminal?.('ended');
  expect(send).not.toHaveBeenCalled();
  expect(current().state).toBe('running');
  host.runtime.mockReturnValue(undefined);
  lookup.mockClear();
  if (scenario === 'unreadable history') read.mockRejectedValueOnce(new Error('History unavailable'));
  await act(async () => { fireEvent.click(screen.getByText('Back to current chat')); });
  expect(lookup).toHaveBeenCalledWith(agent.id);
  expect(read).toHaveBeenCalledTimes(pendingRead ? 3 : 2);
  if (finish) await act(finish);
  expect(current()).toMatchObject({ state: 'sleeping', turnId: null, turnStartedAt: null });
  expect(useChatStore.getState().live[agent.id]).toBe(false);
  expect(screen.getByTestId('chat-user-message')).toBeInTheDocument();
  event.sender.emit('destroyed');
});
