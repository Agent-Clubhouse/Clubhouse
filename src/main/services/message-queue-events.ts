/**
 * What happened to messages waiting in this computer's queues: chat-runtime.ts
 * says it, and Actions listen. Dependency-free, and never carries message text.
 */

import { listenerSet } from '../util/listener-set';

export type LocalQueueDropReason =
  | 'removed'
  | 'clearContext'
  | 'session_close'
  | 'replace'
  | 'send_failed'
  | 'expired'
  | 'latest_only';

export interface LocalQueueTransition {
  agentId: string;
  messageId: string;
  status: 'queued' | 'delivered' | 'dropped';
  source: string;
  queuedAt: number;
  at: number;
  waitedMs: number;
  queueDepth: number;
  messageCount: number;
  reason?: LocalQueueDropReason;
}

const listeners = listenerSet<[transition: LocalQueueTransition]>();

export const onLocalQueueTransition = listeners.on;
export const emitLocalQueueTransition = listeners.emitToCurrent;

export function resetQueueTelemetryForTesting(): void {
  listeners.clear();
}
