import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { VoiceCallCard as VoiceCallCardData } from '../../../../shared/chat/events';
import { namespacedAgentId } from '../../../stores/remoteProjectStore';
import { VoiceCallCard } from './VoiceCallCard';
import { RemoteChatContext } from './remote-chat';
import { ChatMediaContext } from './rich/ChatImages';

const card: VoiceCallCardData = { callId: 'call-1', page: 'calls/call-1.md', title: 'Voice call', state: 'written', summary: 'Checkout is done.' };

describe('voice call transcript host', () => {
  it('reads the transcript for a local chat', async () => {
    const read = vi.spyOn(window.clubhouse.dispatcher, 'readCallLog').mockResolvedValue({ page: card.page, text: 'Person: Hello.', truncated: false });
    render(<VoiceCallCard card={card} />);
    fireEvent.click(screen.getByRole('button', { name: 'View transcript' }));
    await waitFor(() => expect(screen.getByTestId('chat-voice-call-transcript')).toHaveTextContent('Person: Hello.'));
    expect(read).toHaveBeenCalledWith(card.page);
  });

  it('keeps the summary but hides the local transcript read in a remote chat', () => {
    const read = vi.spyOn(window.clubhouse.dispatcher, 'readCallLog');
    render(<RemoteChatContext.Provider value={{ machineName: 'Other computer' }}><VoiceCallCard card={card} /></RemoteChatContext.Provider>);
    expect(screen.getByText(card.summary!)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View transcript' })).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it('hides the local read for a follower transcript with a namespaced agent id and no remote context', () => {
    const read = vi.spyOn(window.clubhouse.dispatcher, 'readCallLog');
    render(<ChatMediaContext.Provider value={namespacedAgentId('other-computer', 'dispatcher-chat')}><VoiceCallCard card={card} /></ChatMediaContext.Provider>);
    expect(screen.getByText(card.summary!)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View transcript' })).not.toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });
});
