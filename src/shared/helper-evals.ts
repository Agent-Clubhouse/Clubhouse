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

/** The parent's own final word on the work, given at hand_off. Never inferred. */
export const HELPER_VERDICTS = ['accepted', 'accepted_with_changes', 'rejected'] as const;
export type HelperVerdict = (typeof HELPER_VERDICTS)[number];

/** Why a helper's token figures aren't known to be its whole use (docs/helper-evals.md). */
export const HELPER_USAGE_GAPS = [
  'no_store', 'not_recorded', 'damaged_day', 'read_failed', 'history_lost', 'not_disposed', 'run_missing', 'no_turns',
  'turns_without_usage', 'figures_incomplete', 'subagents_excluded', 'subagents_unknown', 'repeats_unknown', 'turn_cut_off',
] as const;
export type HelperUsageGap = (typeof HELPER_USAGE_GAPS)[number];

/** What one model used in a helper's life: a helper rerouted on wake has more than one. */
export interface HelperModelUsage {
  provider: string;
  model: string;
  tokens: HelperEvalTokenTotals;
}

/** How the token figures were read from the usage store. Absent when they never were. */
export interface HelperUsageCapture {
  /** The figures hold what was recorded up to this time. */
  capturedAtMs: number;
  /** When that reading began, so a slower, older one can't replace it. */
  startedAtMs?: number;
  /** Recorded turns and runs added up. */
  lines: number;
  gaps: HelperUsageGap[];
  /** Left out when nothing was reported, or for more than 16 models. */
  byModel?: HelperModelUsage[];
}

/** Why it can't be told whether a helper's merged work was fixed later (docs/helper-evals.md). */
export const HELPER_LATER_FIX_UNKNOWNS = [
  'no_pull_request', 'no_repository', 'other_repository', 'merge_not_found', 'history_behind', 'bad_dates', 'single_commit', 'only_common_files', 'over_limit', 'git_failed',
] as const;
export type HelperLaterFixUnknown = (typeof HELPER_LATER_FIX_UNKNOWNS)[number];

/** A helper's work as it reached the default branch. */
export interface HelperLandedChange {
  commit: string;
  pullRequest: number | null;
  mergedAtMs: number;
}

/** A later change that may be a fix. Not a confirmed defect: nobody has checked it. */
export interface HelperLaterFixCandidate extends HelperLandedChange {
  /** The helper's commit it came after. */
  follows: string;
  reasons: ('reverts_it' | 'same_files_and_fix_title')[];
  /** The word that made the title read like a fix. */
  titleWord?: string;
  /** Files of the helper's change it also touched, renames followed and common files left out. */
  sharedFiles: number;
  /** The candidate is another change by this helper. */
  sameHelper?: true;
}

/** Worked out from local git history when the roll-up is asked for; never stored. */
export interface HelperLaterFixes {
  /** `checked`: the full 7 days could be read. Only then does an empty `candidates` say that none was found. */
  status: 'checked' | 'pending' | 'unknown' | 'not_applicable';
  unknownReason?: HelperLaterFixUnknown;
  changes: HelperLandedChange[];
  candidates: HelperLaterFixCandidate[];
  candidatesOmitted: number;
  /** All of them, listed or not, except the helper's own changes. */
  candidateCount: number;
  /** Of `candidateCount`, those that revert the helper's work. */
  revertCount: number;
  /** Files of the helper's change that weren't followed because too many commits touch them. A fix there is missed. */
  busyFiles: number;
}

/** Records by what could be told about later fixes. Candidates aren't confirmed defects. */
export interface HelperLaterFixCounts {
  checked: number;
  /** Of `checked`, those with at least one candidate by someone else. Not a defect count: ordinary work often has one. */
  checkedWithCandidates: number;
  /** Of `checkedWithCandidates`, those whose work was reverted: the stronger signal. */
  checkedWithReverts: number;
  /** Of `checked`, those with files that weren't followed because too many commits touch them. */
  checkedWithBusyFiles: number;
  pending: number;
  unknown: number;
  /** Review helpers, which have no change of their own. */
  notApplicable: number;
}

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
    /** Finished chat turns. Null when unknown, also for a terminal or headless run, which is recorded whole. Earlier records hold 0 for unknown. */
    turns: number | null;
    /** Of `turns`, those that reported no token figure. */
    turnsWithoutUsage: number | null;
    /** Summed over the turns that reported each figure; null when none did, never 0. */
    tokens: {
      input: number | null;
      cachedInput: number | null;
      cacheWrite: number | null;
      output: number | null;
      reasoning: number | null;
    };
    tokenCoverage: 'complete' | 'partial' | 'none' | 'not_supported';
    usage?: HelperUsageCapture;
    /** Clubhouse stopped the helper for a disposal while a chat turn was open. That turn's use may never be recorded. */
    turnCutOff?: true;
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
    /** Reported by the parent at hand_off or in a closeout, never counted by the app. Absent or null: unknown. */
    reviewRounds?: number | null;
    /** The parent gave `reviewRounds` at hand_off, so a closeout doesn't replace it until the helper is woken again. */
    reviewRoundsFromParent?: true;
    /** `wakeCount` when `reviewRounds` was given, as for the verdict. */
    reviewRoundsWakeCount?: number;
    /** Absent: the parent gave none. */
    verdict?: HelperVerdict;
    /** `wakeCount` when the verdict was given: work done after a later wake isn't covered by it. */
    verdictWakeCount?: number;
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
  /** Records whose tokens came from more than one model. All of them count here, under the last model routed to. */
  multiModelRecordCount: number;
  /** Records with each reason their tokens aren't known to be whole. */
  usageGapCounts: Partial<Record<HelperUsageGap, number>>;
  /** Records per verdict the parent gave. The rest gave none. */
  verdictCounts: Record<HelperVerdict, number>;
  /** Absent when later fixes weren't looked for. Not part of `cleanLandingRate`. */
  laterFixCandidates?: HelperLaterFixCounts;
}

export interface HelperEvalRollupSummary {
  generatedAt: number;
  totalRecords: number;
  buckets: HelperEvalRollupBucket[];
  /** Absent when later fixes weren't looked for. */
  laterFixes?: {
    /** How to read the counts. */
    note: string;
    windowDays: number;
    unknownReasons: Partial<Record<HelperLaterFixUnknown, number>>;
    /** Records with a candidate, whatever their status, newest helper first. */
    records: (HelperLaterFixes & { evalId: string })[];
    recordsOmitted: number;
  };
  applyMode: 'proposal_only';
  requiresUserApproval: true;
  autoApplied: false;
  memoryMutated: false;
}

/** Coverage and gaps as the judge may see them. Which figures a CLI leaves out, and why, would name it. */
export type BlindedHelperEvalCoverage = 'known' | 'unknown';
/** Both or neither. The other figures are left out: only some CLIs report them. */
export interface BlindedHelperEvalTokens {
  input: number | null;
  output: number | null;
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
  tokens: BlindedHelperEvalTokens;
  tokenCoverage: BlindedHelperEvalCoverage;
  tokenCoverageCounts: Record<BlindedHelperEvalCoverage, number>;
  /** Records whose tokens came from more than one model. All of them count here, under the last model routed to. */
  multiModelRecordCount: number;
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
  turns: number | null;
  reviewRounds: number | null;
  tokens: BlindedHelperEvalTokens;
  tokenCoverage: BlindedHelperEvalCoverage;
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
