/**
 * Main-process bus for stamped chat events. The chat runtime publishes; the
 * renderer bridge, Annex, the status bridge and (later) telemetry subscribe.
 * Chat owns this bus and imports nothing from its consumers.
 */

import type { ChatEvent } from '../../../shared/chat';

export type ChatEventListener = (event: ChatEvent) => void;

const listeners = new Set<ChatEventListener>();

export function publishChatEvent(event: ChatEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // A failing consumer must not break the runtime or other consumers.
    }
  }
}

export function onChatEvent(listener: ChatEventListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A message whose already sent text must be replaced wherever it is still held (#3905). */
export interface ChatRedaction {
  agentId: string;
  sessionId: string;
  messageId: string;
  /** What the message says now. */
  text: string;
}

/** `event` without the withdrawn text, or undefined when it holds none of it. Chunks become empty and keep their seq. */
export function redactedChatEvent(event: ChatEvent, { agentId, sessionId, messageId, text }: ChatRedaction): ChatEvent | undefined {
  if (event.type !== 'agent_message_chunk' && event.type !== 'agent_message') return undefined;
  if (event.agentId !== agentId || event.sessionId !== sessionId || event.data.messageId !== messageId) return undefined;
  const replacement = event.type === 'agent_message' ? text : '';
  return event.data.text === replacement ? undefined : { ...event, data: { ...event.data, text: replacement } };
}

const redactionListeners = new Set<(redaction: ChatRedaction) => void>();

/** For consumers that keep sent events, so they can drop the text from them. */
export function publishChatRedaction(redaction: ChatRedaction): void {
  for (const listener of redactionListeners) {
    try {
      listener(redaction);
    } catch {
      // telemetry-exempt: a failing consumer must not break the runtime or other consumers.
    }
  }
}

export function onChatRedaction(listener: (redaction: ChatRedaction) => void): () => void {
  redactionListeners.add(listener);
  return () => { redactionListeners.delete(listener); };
}

/** For tests. */
export function removeAllChatEventListeners(): void {
  listeners.clear();
  redactionListeners.clear();
}
