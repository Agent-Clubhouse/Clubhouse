import type { HelperHandoffHow } from './types';
import type { HelperRunOutcome, HelperSpawnResult, HelperTaskProfile } from './telemetry/helper-usage-contract';

/** Device-local lifecycle data. Never pass these records to exported telemetry. */
export const HELPER_EVAL_SCHEMA_VERSION = 1 as const;

/** Hard UTF-8 byte ceiling for optional host-managed closeout Markdown files. */
export const HELPER_CLOSEOUT_MAX_BYTES = 16 * 1024;
export const HELPER_CLOSEOUT_MAX_SUMMARY_CHARS = 2_000;
export const HELPER_CLOSEOUT_MAX_ARTIFACTS = 20;
export const HELPER_CLOSEOUT_MAX_LIST_ITEMS = 10;
export const HELPER_CLOSEOUT_MAX_ITEM_CHARS = 400;
export const HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS = 1_000;
export const HELPER_ARTIFACT_KINDS = ['pr', 'commit', 'branch', 'issue', 'artifact'] as const;
export type HelperArtifactKind = (typeof HELPER_ARTIFACT_KINDS)[number];
export type HelperEvalTokenCoverage = 'complete' | 'partial' | 'none' | 'not_supported';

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

export interface HelperCloseoutReviewFeedback {
  rounds?: number;
  notes?: string[];
}

export interface HelperCloseoutInput {
  summary: string;
  artifacts?: HelperArtifactRef[];
  learnings?: string[];
  gotchas?: string[];
  reviewFeedback?: HelperCloseoutReviewFeedback;
}

export interface HelperCloseoutWriteResult {
  evalId: string;
  helperId: string;
  /** Relative filename inside `<baseDir>/helper-evals/closeouts/` (strictly `<evalId>.md`). */
  file: string;
  writtenAtMs: number;
  bytes: number;
  redactionCount: number;
  artifactCount: number;
  reviewRounds: number | null;
}

export interface HelperEvalRollupFilters {
  projectId?: string;
  taskProfile?: HelperTaskProfile;
  difficulty?: 'easy' | 'medium' | 'hard';
  provider?: string;
  model?: string;
  effort?: string;
  mappingRevision?: string;
  fromTs?: number;
  toTs?: number;
}

export interface HelperEvalTokenTotals {
  input: number | null;
  cachedInput: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoning: number | null;
}

export interface HelperEvalRollupBucket {
  key: string;
  taskProfile: HelperTaskProfile;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  mappingRevision: string | null;
  sampleCount: number;
  completedCount: number;
  cleanLandingCount: number;
  cleanLandingRate: number | null;
  forcedDisposalCount: number;
  forcedDisposalRate: number | null;
  closeoutCount: number;
  medianActiveDurationMs: number | null;
  p90ActiveDurationMs: number | null;
  medianWallDurationMs: number | null;
  p90WallDurationMs: number | null;
  medianTurns: number | null;
  p90Turns: number | null;
  medianReviewRounds: number | null;
  medianQuotaBurnWeeklyBp: number | null;
  medianQuotaBurnFiveHourBp: number | null;
  tokens: HelperEvalTokenTotals;
  tokenCoverage: HelperEvalTokenCoverage;
  tokenCoverageCounts: Record<HelperEvalTokenCoverage, number>;
}

export interface HelperEvalRollupSummary {
  generatedAt: number;
  totalRecords: number;
  buckets: HelperEvalRollupBucket[];
  applyMode: 'proposal_only';
  requiresUserApproval: true;
  autoApplied: false;
  memoryMutated: false;
}

export interface BlindedHelperEvalRollupBucket {
  candidateLabel: string;
  taskProfile: HelperTaskProfile;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  effort: null;
  mappingRevision: string | null;
  sampleCount: number;
  completedCount: number;
  cleanLandingCount: number;
  cleanLandingRate: number | null;
  forcedDisposalCount: number;
  forcedDisposalRate: number | null;
  closeoutCount: number;
  medianActiveDurationMs: number | null;
  p90ActiveDurationMs: number | null;
  medianWallDurationMs: number | null;
  p90WallDurationMs: number | null;
  medianTurns: number | null;
  p90Turns: number | null;
  medianReviewRounds: number | null;
  medianQuotaBurnWeeklyBp: number | null;
  medianQuotaBurnFiveHourBp: number | null;
  tokens: HelperEvalTokenTotals;
  tokenCoverage: HelperEvalTokenCoverage;
  tokenCoverageCounts: Record<HelperEvalTokenCoverage, number>;
}

export interface BlindedHelperEvalRecordSummary {
  evalId: string;
  helperAlias: string;
  parentAlias: string;
  projectAlias: string | null;
  candidateLabel: string;
  taskProfile: HelperTaskProfile;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  mappingRevision: string | null;
  missionSummary: string;
  runOutcome: HelperRunOutcome;
  cleanLanding: boolean;
  forcedDisposal: boolean;
  activeRunDurationMs: number | null;
  wallDurationMs: number | null;
  turns: number;
  reviewRounds: number | null;
  tokens: HelperEvalTokenTotals;
  tokenCoverage: HelperEvalTokenCoverage;
  closeoutPresent: boolean;
  closeoutExcerpt?: string;
}

export interface BlindedHelperEvalPacket {
  generatedAt: number;
  totalRecords: number;
  offset: number;
  limit: number;
  buckets: BlindedHelperEvalRollupBucket[];
  records: BlindedHelperEvalRecordSummary[];
  applyMode: 'proposal_only';
  requiresUserApproval: true;
  autoApplied: false;
  memoryMutated: false;
}
