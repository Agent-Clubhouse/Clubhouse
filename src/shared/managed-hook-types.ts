import type { ExecutionPlanDigest } from './managed-agents-types';
import type { HookAssetPayload } from './asset-catalog-types';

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
export interface ManagedHookReview {
  status: ManagedHookStatus;
  event: HookAssetPayload['event'];
  cadence: string;
  matcher: NonNullable<HookAssetPayload['matcher']>;
  projectedMatcher: NonNullable<HookAssetPayload['matcher']> | null;
  nativeMapping: string | null;
  sourceContract: string;
  projectedInput: string;
  projectedOutput: string;
  command: string;
  args: string[];
  interpreter: string;
  timeoutSeconds: number;
  asynchronous: boolean;
  failure: 'deny';
  cwd: 'bundle-root' | 'worktree';
  envNames: string[];
  writableBindings: string[];
  restrictions: string[];
  /** Complete inert content, never HTML/Markdown execution. No host paths or bindings. */
  files: Array<{ path: string; encoding: 'utf8' | 'base64'; content: string; sha256: string; executable: boolean }>;
}
export type HookReviewAction = 'propose' | 'review' | 'approve' | 'deny' | 'revoke' | 'cancel';
export interface ManagedHookRequest {
  action: HookReviewAction;
  pluginId: string;
  constituentKey: string;
  reviewId?: string;
  expectedDigest?: string;
}
export const MANAGED_HOOK_CAPABILITIES = Object.freeze({ version: 1, metadata: true, contentInspection: true,
  propose: true, review: true, deny: true, revoke: true, cancel: true,
  approve: 'requires_admitted_tuple', execution: 'requires_admitted_tuple',
  portableApproval: false, implicitMutationFallback: false });

export interface ManagedHookActionResult { status?: ManagedHookStatus; review?: ManagedHookReview }
