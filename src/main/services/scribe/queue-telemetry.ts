/**
 * Scribe message queue & pickup telemetry bus (#4752 PR 2).
 *
 * Dependency-free module imported by chat-runtime.ts (local queue),
 * annex-delivery-store.ts (cross-computer outbox/deliveries), and
 * ScribeEventCollector. Never carries message bodies or tool arguments.
 *
 * When ScribeEventCollector has no active registrations, zero listeners are
 * attached and emissions are a single-branch O(1) no-op.
 */

import type { AnnexDeliveryState } from '../../../shared/annex-delivery';

export const SCRIBE_QUEUE_STATES = [
  'queued',
  'delivered',
  'replaced',
  'expired',
  'dropped',
  'failed',
  'refused',
  'indeterminate',
] as const;

export type ScribeQueueObservationState = (typeof SCRIBE_QUEUE_STATES)[number];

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

export interface AnnexDeliveryTransition {
  callId: string;
  callerId: string;
  targetId: string;
  tool: string;
  state: AnnexDeliveryState;
  queuedAt: number | null;
  at: number;
  waitedMs: number | null;
  attempts: number;
  reason?: string;
}

export type LocalQueueListener = (transition: LocalQueueTransition) => void;
export type AnnexDeliveryListener = (transition: AnnexDeliveryTransition) => void;

const localListeners = new Set<LocalQueueListener>();
const annexListeners = new Set<AnnexDeliveryListener>();

export function normalizeLocalQueueState(
  status: LocalQueueTransition['status'],
  reason?: LocalQueueDropReason,
): ScribeQueueObservationState {
  if (status === 'queued') return 'queued';
  if (status === 'delivered') return 'delivered';
  switch (reason) {
    case 'expired':
      return 'expired';
    case 'latest_only':
    case 'replace':
      return 'replaced';
    case 'send_failed':
      return 'failed';
    case 'removed':
    case 'clearContext':
    case 'session_close':
    default:
      return 'dropped';
  }
}

export function normalizeAnnexDeliveryState(state: AnnexDeliveryState): ScribeQueueObservationState | null {
  switch (state) {
    case 'queued':
    case 'retry_later':
      return 'queued';
    case 'sending':
      return null;
    case 'delivered':
      return 'delivered';
    case 'refused':
      return 'refused';
    case 'expired':
      return 'expired';
    case 'indeterminate':
      return 'indeterminate';
  }
}

export function onLocalQueueTransition(listener: LocalQueueListener): () => void {
  localListeners.add(listener);
  return () => { localListeners.delete(listener); };
}

export function onAnnexDeliveryTransition(listener: AnnexDeliveryListener): () => void {
  annexListeners.add(listener);
  return () => { annexListeners.delete(listener); };
}

export function emitLocalQueueTransition(transition: LocalQueueTransition): void {
  if (localListeners.size === 0) return;
  for (const listener of [...localListeners]) {
    try {
      listener(transition);
    } catch {
      // telemetry-exempt: a failing queue observer must never interrupt message delivery
    }
  }
}

export function emitAnnexDeliveryTransition(transition: AnnexDeliveryTransition): void {
  if (annexListeners.size === 0) return;
  for (const listener of [...annexListeners]) {
    try {
      listener(transition);
    } catch {
      // telemetry-exempt: a failing delivery observer must never interrupt outbox commits
    }
  }
}

export function hasQueueTelemetryListeners(): boolean {
  return localListeners.size > 0 || annexListeners.size > 0;
}

export function resetQueueTelemetryForTesting(): void {
  localListeners.clear();
  annexListeners.clear();
}
