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
/** Safe review projection of the complete canonical plan; never a host admission binding. */
export interface ManagedHookReviewFile {
  path: string; sha256: string; bytes: number; executable: boolean; mode: '0400' | '0500';
}
export interface ManagedHookFinalPlan {
  version: 1;
  target: { provider: string; runtime: string; platform: string; adapterVersion: number };
  digestContext: { previous: ExecutionPlanDigest | null; proposed: ExecutionPlanDigest };
  provenance: Array<{ pluginId: string; format: 'claude-code' | 'antigravity' | 'clubhouse'; importerVersion: number;
    manifestSha256: string; sourceSnapshotSha256: string; repositoryUrl: string | null; commit: string | null }>;
  selections: Array<{ id: string; enabled: boolean; excludedConstituents: string[] }>;
  plugins: Array<{ id: string; revision: number | null; scope: 'app' | 'project' | null; integrity: 'verified' | 'missing' | 'corrupt';
    constituents: Array<{ key: string; kind: 'skill' | 'rule' | 'mcp' | 'hook'; assetId: string; revision: number; sha256: string }>;
    inventory: ManagedHookReviewFile[] }>;
  projection: {
    instructions: { destination: string; bytes: number; sha256: string; order: Array<{ id: string; revision: number; bytes: number; sha256: string }> };
    skills: Array<{ id: string; revision: number; destination: string; files: ManagedHookReviewFile[] }>;
    mcps: Array<{ id: string; revision: number; origin: 'standalone' | 'bundled'; serverKey: string; transport: 'stdio' | 'http' | 'sse';
      definitionSha256: string; envNames: string[]; selected: boolean; excluded: boolean; route: 'ordinary' | 'installation_route_disabled' }>;
    handlerOrder: Array<{ pluginId: string; constituentKey: string; event: HookAssetPayload['event']; nativeMapping: string | null;
      sourceContract: HookAssetPayload['sourceContract']; commandSha256: string; argsSha256: string; contractSha256: string;
      matcher: NonNullable<HookAssetPayload['matcher']>; timeoutSeconds: number; asynchronous: boolean;
      cwd: 'bundle-root' | 'worktree'; envNames: string[]; selected: boolean; excluded: boolean }>;
    blocked: boolean; reasonCodes: string[];
  };
  protectedComposition: { version: string; provider: string; mandatoryFirst: true; pluginCanReplace: false; pluginCanExclude: false;
    pluginCanOverwriteArray: false; callbackCredentials: 'host-only'; permissionEvent: string | null; mandatoryHandlers: string[];
    statusIsPermissionEnforcement: false; failure: 'deny'; cleanup: 'ownership-receipt-only' };
  nativeIsolation: { version: 1; strategy: 'isolate-or-refuse'; reload: 'recheck-every-launch-resume-dispatch';
    effectiveRuntime: string; hostWitness: 'required-host-only' };
}
export interface ManagedHookReview {
  finalPlan: ManagedHookFinalPlan;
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
