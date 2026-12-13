/**
 * Main-process bus for stamped chat events. The chat runtime publishes; the
 * renderer bridge, Annex, the status bridge and (later) telemetry subscribe.
 * Chat owns this bus and imports nothing from its consumers.
 */

import type { ChatEvent } from '../../../shared/chat';

export type ChatEventListener = (event: ChatEvent) => void;

const listeners = new Set<ChatEventListener>();

// Main-only. The stale predicate closes over the original installation and driver session.
export interface InstallationOutput {
  readonly agentId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly isRuntime: (candidate: unknown) => boolean;
  readonly stale: () => boolean;
}

type Capture = (origin: InstallationOutput) => ChatEventListener | undefined;
const captures = new WeakMap<ChatEventListener, Capture>();

/** Freeze eligible subscriptions before the runtime queues any work. No event data participates. */
export function captureInstallationOutput(origin: InstallationOutput): ReadonlyMap<ChatEventListener, ChatEventListener> {
  const deliveries = new Map<ChatEventListener, ChatEventListener>();
  for (const listener of [...listeners]) {
    try {
      const deliver = captures.get(listener)?.(origin);
      if (deliver) deliveries.set(listener, deliver);
    } catch { /* telemetry-exempt: private capture failure excludes only this consumer. */ }
  }
  return deliveries;
}

export function publishChatEvent(event: ChatEvent, stale?: () => boolean, deliveries?: ReadonlyMap<ChatEventListener, ChatEventListener>): void {
  for (const listener of listeners) {
    if (stale?.()) return;
    try {
      if (stale) {
        // Installation output has no ordinary fallback, even if capture failed or was declined.
        if (captures.has(listener)) deliveries?.get(listener)?.(event);
      } else listener(event);
    } catch {
      // A failing consumer must not break the runtime or other consumers.
    }
  }
}

export function onChatEvent(listener: ChatEventListener, capture?: Capture): () => void {
  // Even a re-subscription with the same callback gets a distinct lifetime.
  const entry = capture ? (event: ChatEvent) => listener(event) : listener;
  if (capture) captures.set(entry, capture);
  listeners.add(entry);
  return () => { listeners.delete(entry); };
}

/** For tests. */
export function removeAllChatEventListeners(): void {
  listeners.clear();
}
