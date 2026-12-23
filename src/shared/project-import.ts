export interface ImportInput {
  url: string;
  destination: string;
  branch?: string;
}

export interface RemoteIdentity {
  url: string;
  defaultBranch: string;
  branch: string;
  commit: string;
  headCommit: string;
}

export interface ImportPlan extends RemoteIdentity {
  id: string;
  agentId: string;
  destination: string;
  parent: string;
  parentIdentity: string;
  createdAt: number;
  expiresAt: number;
  effects: readonly string[];
}

export type ImportPhase = 'reserved' | 'initializing' | 'fetching' | 'checking_out' | 'cloned' | 'registering'
  | 'completed' | 'partial' | 'cancelled' | 'interrupted' | 'failed';

export interface ImportAgentCreation {
  key: string;
  requestId: string;
  phase: 'reserved' | 'completed' | 'failed';
  agentId?: string;
  /** Creation is complete, but its separate receipt save still needs reconciliation. */
  receiptSaved?: false;
}

export interface ImportReceipt {
  id: string;
  plan: ImportPlan;
  phase: ImportPhase;
  updatedAt: number;
  directoryIdentity?: string;
  cloneCompleted: boolean;
  projectId?: string;
  gitignore?: 'updated' | 'unchanged' | 'failed';
  reason?: string;
  failedAt?: ImportPhase;
  progress?: number;
  /** The import itself never creates or starts an agent. The separate builder outcome is below. */
  agentCreated: false;
  agentStarted: false;
  agentCreation?: ImportAgentCreation;
  retirement?: ImportRetirement;
}

export interface ImportStatus extends ImportReceipt {
  message?: string;
  agentRecovery?: string;
  recovery: string;
}

export type ImportUserResult<T> = { ok: true; value: T } | { ok: false; reason: string; message: string };

export interface ImportedAgentReview {
  importId: string;
  projectId: string;
  projectPath: string;
  name: string;
  templateId?: string;
  templateName?: string;
  settings: import('./managed-agents-types').ManagedTemplateSettings;
  setup?: Omit<import('./managed-agents-types').ManagedAgentSetup, 'version'>;
  connectToDispatcher: boolean;
  effects: readonly string[];
}

/** A person's release of a stopped attempt's claim, in versions that asked for one. Kept as it was saved. */
export interface ImportRetirement {
  id: string;
  importId: string;
  agentId: string;
  destination: string;
  directoryIdentity?: string;
  project?: { id: string; path: string };
  outcome: { phase: ImportPhase; reason?: string; failedAt?: ImportPhase };
  reviewedAt: number;
  phase: 'pending' | 'completed';
}
