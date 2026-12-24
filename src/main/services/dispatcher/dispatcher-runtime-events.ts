/** Events of an agent's current chat session, for main-process observers of the Dispatcher. */
import type { ChatEvent } from '../../../shared/chat';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';

export function onDispatcherRuntimeEvent(matches: (agentId: string) => boolean, listener: (event: ChatEvent) => void): () => void {
  return onChatEvent((event) => {
    if (!matches(event.agentId)) return;
    const currentSession = getAgentRuntime(event.agentId)?.getSessionId?.();
    if (currentSession && currentSession !== event.sessionId) return;
    listener(event);
  });
}
