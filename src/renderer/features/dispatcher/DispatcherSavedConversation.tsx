import { useMemo, useState } from 'react';
import type { Agent } from '../../../shared/types';
import { CHAT_TRANSCRIPT_TAIL, useChatState, useChatTranscript, useEarlierHistory } from '../agents/chat/useChatSession';
import { ChatStream } from '../agents/chat/ChatStream';
import { ChatHistory } from '../agents/chat/ChatHistory';
import { groupChatState, useGroupChatContext } from './group-chat';
import { Button } from '../../components/Button';

/** Local transcript only. Sleeping conversations never expose live approval controls. */
export function DispatcherSavedConversation({ agent }: { agent: Agent }) {
  useChatTranscript(agent.id, CHAT_TRANSCRIPT_TAIL);
  const state = useChatState(agent.id);
  const group = useGroupChatContext(agent);
  const shown = useMemo(() => state && group ? groupChatState(state, group) : state, [state, group]);
  const earlier = useEarlierHistory(agent.id);
  const [history, setHistory] = useState(false);
  return <section className="w-full min-h-0 text-left" aria-label="Saved conversation">
    <Button kind="quiet" onClick={() => setHistory(!history)}>{history ? 'Back to conversation' : 'Chat history'}</Button>
    {history ? <ChatHistory agentId={agent.id} currentSessionId={null} onClose={() => setHistory(false)} />
      : shown && <ChatStream state={shown} agentName={agent.name} announce={false} onShowEarlier={earlier.partial ? earlier.loadAll : undefined} />}
  </section>;
}
