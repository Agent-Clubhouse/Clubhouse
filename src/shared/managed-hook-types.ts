import type { ExecutionPlanDigest } from './managed-agents-types';

export const MANAGED_HOOK_EVENTS = ['session.start', 'tool.before', 'tool.after', 'tool.failure', 'turn.stop', 'session.end',
  'user.prompt', 'model.before', 'model.after', 'permission.request', 'context.after_compact'] as const;
export type ManagedHookEvent = typeof MANAGED_HOOK_EVENTS[number];
export type HookReviewState = 'unapproved' | 'proposed' | 'reviewed' | 'approved' | 'denied' | 'revoked' | 'retired' | 'stale' | 'expired';
export type HookInvocationOutcome = 'never' | 'not_matched' | 'queued' | 'running' | 'observed' | 'denied' | 'failed' | 'timed_out' | 'malformed' | 'cancelled' | 'cancellation_pending';
export interface ManagedHookStatus {
  pluginId: string;
  constituentKey: string;
  executionPlanDigest: ExecutionPlanDigest;
  state: HookReviewState;
  registration: 'not_registered' | 'registered' | 'retired';
  lastInvocation: HookInvocationOutcome;
  capability: 'unsupported' | 'eligible';
  reason: string;
  /** Review identity is a comparison pin, never execution authority. */
  reviewId: string | null;
  expiresAt: number | null;
}
