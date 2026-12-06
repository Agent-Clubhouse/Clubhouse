import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import type { ChatEvent } from '../../../../shared/chat';
import { foldChatEvents, useChatStore } from '../../../stores/chatStore';
import { useToastStore } from '../../../stores/toastStore';
import { ChatViewBody } from './ChatView';
import { useChatActions, useChatDraftStore } from './useChatSession';
import { RemoteChatContext } from './remote-chat';
import { chatFixture } from './fixtures';
import { promptSource, typePrompt } from './prompt-editor.testing';

const id = 'remote||host||agent';
const agent = { id, projectId: 'remote||host||project', name: 'Remote agent', kind: 'durable', status: 'running', color: 'blue' } as Agent;
function RemoteView({ onSwitch }: { onSwitch?: () => void }) {
  const state = useChatStore((store) => store.agents[id]);
  const actions = useChatActions(id);
  return <RemoteChatContext.Provider value={{ machineName: 'Studio' }}><ChatViewBody agent={agent} state={state} actions={actions} context="popout" onSwitchToTerminal={onSwitch} /></RemoteChatContext.Provider>;
}
function setup(authRequired = false) {
  const events = chatFixture('claude', 'conversation').map((event) => ({ ...event, agentId: id }));
  if (authRequired) {
    const last = events[events.length - 1];
    events.push({ ...last, seq: last.seq + 1, type: 'error', data: { code: 'auth_required', message: 'Host CLI needs login', fatal: false } } as ChatEvent);
  }
  useChatStore.setState({ agents: { [id]: foldChatEvents(undefined, id, events) } });
}
beforeEach(() => {
  useChatDraftStore.setState({ drafts: {}, attachments: {}, pendingSends: {}, failedSends: {}, uncertainDrafts: {} });
  useToastStore.setState({ toasts: [] });
  window.clubhouse.annexClient.chatCommand = vi.fn().mockResolvedValue({ status: 'completed', result: { delivery: 'prompt' } });
  window.clubhouse.chat.sendMessage = vi.fn();
  window.clubhouse.agent.getDurableConfig = vi.fn();
  setup();
});

describe('remote chat session controls', () => {
  it.each(['/compact', '/clear'])('submits %s through the host receipt path and clears the draft after confirmation', async (text) => {
    render(<RemoteView />);
    typePrompt(screen.getByLabelText('Message'), text);
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('host', expect.objectContaining({ type: 'chat.send', agentId: 'agent', text })));
    await waitFor(() => expect(promptSource(screen.getByLabelText('Message'))).toBe(''));
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(window.clubhouse.chat.sendMessage).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it.each(['/compact', '/clear'])('shows the host failure for %s and retains the draft', async (text) => {
    window.clubhouse.annexClient.chatCommand = vi.fn().mockResolvedValue({ status: 'failed', error: { message: 'Host refused session control' } });
    render(<RemoteView />);
    typePrompt(screen.getByLabelText('Message'), text);
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(useToastStore.getState().toasts[0]?.message).toContain('Host refused session control'));
    expect(await screen.findByTestId('chat-draft-unconfirmed')).toBeInTheDocument();
    expect(promptSource(screen.getByLabelText('Message'))).toBe(text);
    expect(window.clubhouse.chat.sendMessage).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('shows and invokes the host-owned switch callback from the remote login banner', () => {
    setup(true);
    const onSwitch = vi.fn();
    render(<RemoteView onSwitch={onSwitch} />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to CLI to log in' }));
    expect(onSwitch).toHaveBeenCalledOnce();
    expect(window.clubhouse.chat.sendMessage).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('withholds remote attachment input until capabilities load, then allows both images:true and images:false (#4668)', async () => {
    const stage = vi.fn()
      .mockResolvedValueOnce({ id: 'att-img', name: 'shot.png', kind: 'image', mimeType: 'image/png', size: 12, pasted: true })
      .mockResolvedValueOnce({ id: 'att-file', name: 'notes.md', kind: 'file', mimeType: 'text/plain', size: 7, pasted: false });
    window.clubhouse.chat.stageAttachment = stage;
    const loaded = useChatStore.getState().agents[id];
    useChatStore.setState({ agents: { [id]: { ...loaded, state: 'idle', capabilities: null } } });
    const { rerender } = render(<RemoteView />);
    expect(screen.queryByTestId('chat-attach-input')).toBeNull();

    act(() => {
      useChatStore.setState({ agents: { [id]: { ...loaded, state: 'idle', capabilities: { ...loaded.capabilities!, images: true } } } });
    });
    rerender(<RemoteView />);
    const input = screen.getByTestId('chat-attach-input');
    fireEvent.change(input, { target: { files: [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' })] } });
    expect(await screen.findByTestId('chat-attachment')).toHaveTextContent('shot.png');
    expect(stage).toHaveBeenNthCalledWith(1, id, expect.any(File), { imagesAllowed: true });

    act(() => {
      useChatDraftStore.setState({ drafts: {}, attachments: {}, pendingSends: {}, failedSends: {}, uncertainDrafts: {} });
      useChatStore.setState({ agents: { [id]: { ...loaded, state: 'idle', capabilities: { ...loaded.capabilities!, images: false } } } });
    });
    rerender(<RemoteView />);
    fireEvent.change(screen.getByTestId('chat-attach-input'), { target: { files: [new File(['# notes'], 'notes.md', { type: 'text/markdown' })] } });
    expect(await screen.findByTestId('chat-attachment')).toHaveTextContent('notes.md');
    expect(stage).toHaveBeenNthCalledWith(2, id, expect.any(File), { imagesAllowed: false });
  });
});
