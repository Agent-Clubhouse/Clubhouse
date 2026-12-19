/**
 * Per-agent MCP installations. Only InstallationStatus is a public projection.
 * All other records belong to the executing host. References identify immutable
 * records in their respective stores and confer no permission to read or use them.
 */
declare const referenceKind: unique symbol;
export type InstallationRef<K extends string> = string & { readonly [referenceKind]: K };
export type InstallationId = InstallationRef<'installation'>;

export interface InstallationOwner {
  readonly hostInstance: string;
  readonly projectRegistration: string;
  readonly agentIncarnation: string;
}

export interface InstallationTarget extends InstallationOwner {
  readonly partId: string;
}

/** Templates and copies select catalog parts. They carry no local state. */
export interface InstallationSelection {
  readonly mcps: readonly string[];
}

/** Options refer to a pinned catalog schema. No command, environment or argument text. */
export type StdioChoice =
  | { readonly optionId: number; readonly kind: 'flag'; readonly enabled: boolean }
  | { readonly optionId: number; readonly kind: 'choice'; readonly index: number }
  | { readonly optionId: number; readonly kind: 'port'; readonly port: number };

export interface InstallationSettings {
  readonly profile: InstallationRef<'profile'>;
  readonly profileRevision: number;
  readonly overrides: InstallationRef<'overrides'> | null;
  readonly stdio: readonly StdioChoice[];
}

/** Never sync, export or inherit these handles. Each belongs to one installation and generation. */
export interface LocalInstallationState {
  readonly settings: InstallationSettings;
  readonly binding: InstallationRef<'binding'> | null;
  readonly approval: InstallationRef<'approval'> | null;
}

export interface InstallationEpoch {
  readonly boot: InstallationRef<'boot'>;
  readonly policy: number;
  readonly authorization: number;
}

export interface InstallationVersion extends InstallationTarget {
  readonly installationId: InstallationId;
  readonly partRevision: number;
  readonly revision: number;
  readonly generation: number;
}

/** Compare the entire base under the writer, including the pending stage, before committing. */
export interface InstallationTransaction {
  readonly id: InstallationRef<'transaction'>;
  readonly epoch: InstallationEpoch;
  readonly base: InstallationVersion;
  readonly appliedRevision: number;
  readonly stagedRevision: number | null;
}

/** References resolve locally to the exact reviewed values for this revision. */
export interface InstallationReviewSide {
  readonly recipient: InstallationRef<'recipient'>;
  readonly resource: InstallationRef<'resource'>;
  readonly issuer: InstallationRef<'issuer'>;
  readonly access: InstallationRef<'access'>;
  readonly executable: InstallationRef<'executable'> | null;
  readonly settings: InstallationSettings;
}

export type InstallationAction =
  | { readonly kind: 'configure' | 'apply' | 'verify' }
  | { readonly kind: 'connect'; readonly method: InstallationRef<'method'>; readonly slot: InstallationRef<'slot'> }
  | { readonly kind: 'disconnect'; readonly scope: 'local' | 'remote' }
  | { readonly kind: 'restart'; readonly timing: 'immediate' | 'when-idle' };

/** Host-only, one use. An uncommitted installation ID identifies a reservation. */
export interface InstallationReview {
  readonly transaction: InstallationTransaction;
  readonly requester: InstallationRef<'requester'>;
  readonly origin: InstallationRef<'origin'>;
  readonly before: InstallationReviewSide | null;
  readonly after: InstallationReviewSide | null;
  readonly action: InstallationAction;
  readonly expiresAt: number;
}

export interface InstallationPlanEntry extends InstallationVersion {
  readonly appliedRevision: number;
  readonly enabled: boolean;
  readonly brokerPolicyVersion: number;
  readonly profileRevision: number;
}

/** Applied entries only, unique and sorted by part ID, all for the same owner. */
export interface InstallationPlan {
  readonly version: 1;
  readonly epoch: InstallationEpoch;
  readonly entries: readonly InstallationPlanEntry[];
  readonly provider: InstallationRef<'provider'>;
  readonly driver: InstallationRef<'driver'>;
  readonly mode: 'terminal' | 'headless' | 'chat';
  readonly adapterBuild: InstallationRef<'build'>;
  readonly launchPolicyRevision: number;
}

export interface InstallationReceipt {
  readonly plan: InstallationPlan;
  readonly launch: InstallationRef<'launch'>;
  readonly session: InstallationRef<'session'>;
}

/** Fence through the recorded generation. Retirement covers every future generation too. */
export interface InstallationDenial extends InstallationVersion {
  readonly kind: 'disconnect' | 'retire';
  readonly transactionId: InstallationRef<'transaction'>;
}

/** Cached only. The approved host may include a nondefault port, never a path or user info. */
export interface InstallationStatus {
  readonly host?: InstallationRef<'approved-host'>;
  readonly configuration: 'absent' | 'staged' | 'restart_required' | 'current' | 'blocked' | 'unsupported';
  readonly transport: 'offline' | 'starting' | 'connected' | 'failed';
  readonly authority: 'disabled' | 'needs_sign_in' | 'ready' | 'locked' | 'quarantined' | 'disconnected';
  readonly provider: 'pending' | 'loaded' | 'missing' | 'not_confirmed';
  readonly identity: 'unknown' | 'match' | 'mismatch' | 'stale';
  readonly revocation: 'pending' | 'confirmed' | 'unconfirmed';
}
