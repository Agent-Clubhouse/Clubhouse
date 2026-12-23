import { onChatEvent } from './agent-runtime/chat-event-bus';
import { onAppEvent } from './app-event-bus';

/** What a turn context needs to hear: which session it belongs to, and when a turn, or work the provider started itself, begins and ends. */
export interface TrackedTurnContext {
  sessionId(): string | undefined;
  ownSession(sessionId: string): void;
  startSystem(): void;
  endSystem(): void;
  end(): void;
  clear(): void;
}

/** Tell `context` about an agent's turns, from chat events and from CLI hooks. Returns the function that stops the listening. */
export function trackAgentTurns(agentId: string, context: TrackedTurnContext, on: {
  chatTurn: (turnId: string | undefined) => void;
  /** After work the provider started itself has begun. */
  systemTurn?: () => void;
  hookTurn: (prompt: boolean) => void;
  deleted: () => void;
}): () => void {
  let chatTurn: { sessionId: string; turnId?: string; system: boolean } | undefined;
  const stopChat = onChatEvent((event) => {
    if (event.agentId !== agentId) return;
    if (event.type === 'session_started') {
      if (context.sessionId() !== event.sessionId) chatTurn = undefined;
      context.ownSession(event.sessionId);
    }
    if (event.type === 'turn_started') {
      context.ownSession(event.sessionId);
      chatTurn = { sessionId: event.sessionId, turnId: event.turnId, system: event.data.trigger === 'system' };
      if (chatTurn.system) { context.startSystem(); on.systemTurn?.(); }
      else on.chatTurn(event.turnId);
    }
    if (event.type === 'turn_ended' && context.sessionId() === event.sessionId && chatTurn?.sessionId === event.sessionId && chatTurn.turnId === event.turnId) {
      // A late end from a distinct provider turn must not close its successor.
      if (chatTurn.system) context.endSystem();
      else context.end();
      chatTurn = undefined;
    }
    if ((event.type === 'notice' && event.data.code === 'context_cleared')
      || ((context.sessionId() === undefined || context.sessionId() === event.sessionId)
        && (event.type === 'session_ended' || (event.type === 'session_state' && event.data.state === 'error')))) {
      chatTurn = undefined;
      context.clear();
    }
  });
  const stopApp = onAppEvent((event) => {
    if (!('agentId' in event) || event.agentId !== agentId) return;
    // Hooks lack a chat turn id. While explicit provider-owned work is open,
    // they cannot prove that a pending remote input has started instead.
    if (chatTurn?.system && chatTurn.sessionId === context.sessionId() && (event.type === 'turn.started' || event.type === 'turn.ended')) return;
    if (event.type === 'turn.started' && event.via !== 'chat') on.hookTurn(!!event.prompt);
    if (event.type === 'turn.ended' && event.via !== 'chat') context.end();
    if (event.type === 'agent.asleep') { chatTurn = undefined; context.clear(); }
    if (event.type === 'agent.deleted') on.deleted();
  });
  return () => { stopChat(); stopApp(); };
}
