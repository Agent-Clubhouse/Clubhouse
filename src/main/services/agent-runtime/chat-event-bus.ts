/**
 * Main-process bus for stamped chat events. The chat runtime publishes; the
 * renderer bridge, Annex, the status bridge and (later) telemetry subscribe.
 * Chat owns this bus and imports nothing from its consumers.
 */

import type { ChatEvent } from '../../../shared/chat';
import { listenerSet } from '../../util/listener-set';

export type ChatEventListener = (event: ChatEvent) => void;

const listeners = listenerSet<[event: ChatEvent]>();

export function publishChatEvent(event: ChatEvent): void {
  listeners.emit(event);
}

export function onChatEvent(listener: ChatEventListener): () => void {
  return listeners.on(listener);
}

/** For tests. */
export function removeAllChatEventListeners(): void {
  listeners.clear();
}
