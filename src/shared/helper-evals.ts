import type { HelperHandoffHow } from './types';
import type { HelperRunOutcome, HelperSpawnResult, HelperTaskProfile } from './telemetry/helper-usage-contract';

/** Device-local lifecycle data. Never pass these records to exported telemetry. */
export const HELPER_EVAL_SCHEMA_VERSION = 1 as const;

export interface HelperRoutingSnapshot {
  decisionId: string;
  atMs: number;
  event: 'start' | 'wake_reroute';
  mode: 'auto' | 'preset' | 'explicit';
  policyVersion: number;
  mappingRevision?: string;
  mappingFingerprint?: string;
  requested: {
    provider: string | null;
    model: string | null;
    effort: string | null;
    difficulty: 'easy' | 'medium' | 'hard' | null;
    taskProfile: HelperTaskProfile;
  };
  resolved: {
    provider: string | null;
    model: string | null;
    effort: string | null;
    pool?: string;
    difficulty: 'easy' | 'medium' | 'hard' | null;
  };
  reason?: string;
  fallback?: string;
  budgetMode?: string;
  pacingUrgency?: 'none' | 'medium' | 'high';
  pacingPromoted?: boolean;
}

export interface HelperArtifactRef {
  kind: 'pr' | 'commit' | 'branch' | 'issue' | 'artifact';
  /** Scrubbed URL, SHA, branch name, or repository-relative reference. */
  ref: string;
}

export interface HelperLifecycleEvalRecord {
  schemaVersion: 1;
  evalId: string;
  helperId: string;
  parentAgentId: string;
  /** Registered project ID, never a filesystem path. */
  projectId: string | null;
  crossProject: boolean;
  mission: {
    summary: string;
    taskProfile: HelperTaskProfile;
    difficulty: 'easy' | 'medium' | 'hard' | null;
    templateId?: string;
    addedParts?: string[];
    removedParts?: string[];
    accessLevel?: string;
  };
  /** First start plus the latest bounded reroutes; older snapshots may be omitted. */
  routing: HelperRoutingSnapshot[];
  /** Monotonic host counters; absent only in earlier schema-v1 records. */
  totalReroutes?: number;
  routingTruncated?: number;
  transferredCount: number;
  execution: {
    createdAtMs: number;
    firstStartedAtMs: number | null;
    disposedAtMs: number | null;
    wallDurationMs: number | null;
    activeRunDurationMs: number | null;
    runCount: number;
    wakeCount: number;
    spawnResult: HelperSpawnResult | 'orphaned' | null;
    turns: number;
    turnsWithoutUsage: number;
    tokens: {
      input: number | null;
      cachedInput: number | null;
      cacheWrite: number | null;
      output: number | null;
      reasoning: number | null;
    };
    tokenCoverage: 'complete' | 'partial' | 'none' | 'not_supported';
    quotaBurnBp?: { weekly?: number; fiveHour?: number; attribution: 'whole_login_unknown' | 'interval_isolated' };
  };
  outcome: {
    runOutcome: HelperRunOutcome;
    handoff?: {
      how: HelperHandoffHow;
      atMs: number;
      note: string;
      /** Host-observed HEAD and caller-supplied landing hint (#5883). */
      headSha?: string;
      landingCommit?: string;
    };
    dispose?: {
      status: 'disposed' | 'forced' | 'held' | 'sent-to-user';
      atMs: number;
      forced: boolean;
      checks: { dirty: number; unpushed: number; unmerged: number | null; hadCheckError: boolean };
    };
    artifacts: HelperArtifactRef[];
    reviewRounds?: number | null;
    closeout?: {
      present: boolean;
      writtenAtMs?: number;
      bytes?: number;
      redactionCount?: number;
      file?: string;
    };
  };
}

export type HelperEvalStatus = 'active' | 'completed' | 'disposed_forced' | 'abandoned';
export interface HelperEvalIndexEntry {
  evalId: string;
  segment: string;
  status: HelperEvalStatus;
}
