/**
 * Scribe storage schemas, record types, and strict runtime validators (#4754).
 *
 * Enforces anti-drift contracts at the host boundary:
 * - Episodes require numeric `observedCounts` (rejecting strings like `"unk"`),
 *   monotonic `cursorTo >= cursorFrom`, and explicit `schemaVersion`.
 * - Findings require valid enums, `sampleSize >= 1`, non-empty `evidenceRefs`,
 *   and append-only `corrections[]` (never silently overwriting `title`/`summary`).
 */

import type { ScribeCollectedEvent, ScribeTarget } from './event-collector';
import type { ScribeInactivityAlert } from './inactivity-alerts';
import { validateScribeId } from './scribe-paths';

export const SCRIBE_EPISODE_SCHEMA_VERSION = 1 as const;
export const SCRIBE_FINDING_SCHEMA_VERSION = 1 as const;
export const SCRIBE_REGISTRY_VERSION = 1 as const;

export const SCRIBE_STATUSES = ['active', 'paused', 'stopped', 'expired'] as const;
export type ScribeStatus = (typeof SCRIBE_STATUSES)[number];

export const FINDING_STATUSES = ['open', 'closed', 'dismissed'] as const;
export type ScribeFindingStatus = (typeof FINDING_STATUSES)[number];

export const FINDING_SEVERITIES = ['info', 'warning', 'attention'] as const;
export type ScribeFindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const FINDING_CATEGORIES = [
  'stall',
  'drift',
  'friction',
  'defect',
  'playbook_candidate',
  'calibration',
  'retro',
] as const;
export type ScribeFindingCategory = (typeof FINDING_CATEGORIES)[number];

export const FINDING_CONFIDENCES = ['confirmed', 'hypothesis'] as const;
export type ScribeFindingConfidence = (typeof FINDING_CONFIDENCES)[number];

export const PROPOSED_CHANGE_TARGETS = ['skill', 'instruction', 'preset', 'workflow', 'other'] as const;
export type ScribeProposedChangeTarget = (typeof PROPOSED_CHANGE_TARGETS)[number];

export const SEVERITY_RANK: Readonly<Record<ScribeFindingSeverity, number>> = {
  info: 0,
  warning: 1,
  attention: 2,
};

export const CONFIDENCE_RANK: Readonly<Record<ScribeFindingConfidence, number>> = {
  hypothesis: 0,
  confirmed: 1,
};

export const MAX_SUMMARY_CHARS = 4000;
export const MAX_TITLE_CHARS = 300;
export const MAX_NOTE_CHARS = 2000;
export const MAX_SIGNATURE_KEY_CHARS = 200;
export const MAX_OPEN_THREADS = 50;
export const MAX_THREAD_CHARS = 400;
export const MAX_EVIDENCE_REFS = 50;
export const MAX_EVIDENCE_EXCERPT_CHARS = 600;
export const MAX_FINDING_IDS = 50;
export const MAX_OBSERVED_COUNT_KEYS = 64;
export const MAX_CORRECTIONS = 100;
export const MAX_RELATED_FINDING_IDS = 50;
export const MAX_WORKING_NOTES_CHARS = 4000;

export interface ScribeValidationIssue {
  field: string;
  message: string;
}

export class ScribeValidationError extends Error {
  readonly code = 'validation_error' as const;
  readonly issues: readonly ScribeValidationIssue[];

  constructor(message: string, issues: ScribeValidationIssue[]) {
    super(message);
    this.name = 'ScribeValidationError';
    this.issues = issues;
  }

  toJSON(): { error: { code: 'validation_error'; message: string; issues: readonly ScribeValidationIssue[] } } {
    return {
      error: {
        code: this.code,
        message: this.message,
        issues: this.issues,
      },
    };
  }
}

/** Direct spend accounting: absent provider figures remain `null`, never `0`. */
export interface ScribeSpendSummary {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  turns: number;
}

export function emptyScribeSpend(): ScribeSpendSummary {
  return {
    inputTokens: null,
    cachedInputTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    turns: 0,
  };
}

export type ScribeWakeMode = 'coalesce' | 'interval';

export interface ScribeWakePolicy {
  mode: ScribeWakeMode;
  /** Coalesce window in seconds (10–600) for `coalesce` mode. */
  coalesceSeconds?: number;
  /** Optional periodic check / heartbeat interval in minutes. */
  maxQuietMinutes?: number;
  throttle?: { maxRuns: number; perMinutes: number };
}

export type ScribeSandboxMode = 'read-only' | 'full_access' | 'inherited';

export interface ScribeExampleBrief {
  id: string;
  title: string;
  brief: string;
  goals?: string[];
  defaultDurationMinutes: number;
  wakePolicy: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
  builtIn: boolean;
  updatedAt: number;
}

export interface ScribeRecord {
  id: string;
  title?: string;
  status: ScribeStatus;
  /** Optional running helper agent ID bound to this scribe for MCP scoping. */
  helperAgentId?: string;
  /** Last processed raw event sequence number (>= 0). */
  cursor: number;
  lastPass: number;
  workingNotes?: string;
  spend: ScribeSpendSummary;
  createdAt: number;
  updatedAt: number;
  expiresAt?: string;
  /** Free-form observation brief ("watching X, optionally looking for Y") (#4755). */
  brief?: string;
  /** Optional focus items / hypotheses to track (#4755). */
  goals?: string[];
  /** Watched target set (#4755). */
  targets?: ScribeTarget[];
  /** Wake policy governing the host-owned hidden wake Action (#4755). */
  wakePolicy?: ScribeWakePolicy;
  /** Deterministic host-owned inactivity alert configs bound to this scribe (#4753, #4755). */
  inactivityAlerts?: ScribeInactivityAlert[];
  createdBy?: 'user' | 'dispatcher';
  /** Host-owned hidden wake Action name (`scribe-wake:<scribeId>`) (#4755). */
  wakeActionKey?: string;
  /** Truthful sandbox enforcement status for this scribe's provider/access (#4755). */
  sandboxMode?: ScribeSandboxMode;
  provider?: string;
  model?: string;
  effort?: string | null;
  lastPassAt?: number;
}

export interface ScribeRegistryFile {
  version: typeof SCRIBE_REGISTRY_VERSION;
  scribes: Record<string, ScribeRecord>;
}

export interface ScribeRawEventRecord {
  kind: 'event';
  scribeId: string;
  ingestedAt: number;
  event: ScribeCollectedEvent;
}

export interface ScribeBackpressureMarkerRecord {
  kind: 'backpressure_truncation';
  scribeId: string;
  ts: number;
  droppedCount: number;
  reason: 'per_scribe_soft_cap';
  softCapBytes: number;
  unconsumedBytes: number;
  firstDroppedSeq: number;
  lastDroppedSeq: number;
}

export type ScribeRawRecord = ScribeRawEventRecord | ScribeBackpressureMarkerRecord;

export interface ScribeEvidenceRef {
  eventSeq?: number;
  eventId?: string;
  episodeId?: string;
  ts?: number;
  agentId?: string;
  machineId?: string;
  projectId?: string;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  contextWindow?: string | null;
  excerpt?: string;
}

export interface ScribeEpisodeInput {
  schemaVersion: number;
  scribeId: string;
  pass: number;
  cursorFrom: number;
  cursorTo: number;
  summary: string;
  observedCounts: Record<string, number>;
  openThreads: string[];
  evidenceRefs: ScribeEvidenceRef[];
  findingIds: string[];
  workingNotes?: string;
}

export interface ScribeEpisode {
  id: string;
  schemaVersion: typeof SCRIBE_EPISODE_SCHEMA_VERSION;
  scribeId: string;
  pass: number;
  ts: number;
  cursorFrom: number;
  cursorTo: number;
  summary: string;
  observedCounts: Record<string, number>;
  openThreads: string[];
  evidenceRefs: ScribeEvidenceRef[];
  findingIds: string[];
  spend: ScribeSpendSummary;
}

export interface ScribeProposedChange {
  target: ScribeProposedChangeTarget;
  summary: string;
  rationale?: string;
}

export interface ScribeFindingCorrection {
  ts: number;
  note: string;
  authorId?: string;
  previousStatus?: ScribeFindingStatus;
  newStatus?: ScribeFindingStatus;
  previousSeverity?: ScribeFindingSeverity;
  newSeverity?: ScribeFindingSeverity;
  previousConfidence?: ScribeFindingConfidence;
  newConfidence?: ScribeFindingConfidence;
}

export interface ScribeEmitFindingInput {
  scribeId: string;
  signatureKey?: string;
  severity: ScribeFindingSeverity;
  category: ScribeFindingCategory;
  confidence: ScribeFindingConfidence;
  sampleSize: number;
  title: string;
  summary: string;
  evidenceRefs: ScribeEvidenceRef[];
  proposedChange?: ScribeProposedChange;
  relatedFindingIds?: string[];
  /** Explicit flag to reopen/create a new finding even if signatureKey was previously dismissed. */
  materialNewEvidence?: boolean;
}

export interface ScribeUpdateFindingInput {
  findingId: string;
  status?: ScribeFindingStatus;
  severity?: ScribeFindingSeverity;
  confidence?: ScribeFindingConfidence;
  addSampleSize?: number;
  incrementRecurrence?: boolean;
  addEvidenceRefs?: ScribeEvidenceRef[];
  addRelatedFindingIds?: string[];
  proposedChange?: ScribeProposedChange;
  correction?: string;
}

export interface ScribeFinding {
  id: string;
  schemaVersion: typeof SCRIBE_FINDING_SCHEMA_VERSION;
  scribeId: string;
  signatureKey?: string;
  status: ScribeFindingStatus;
  severity: ScribeFindingSeverity;
  category: ScribeFindingCategory;
  confidence: ScribeFindingConfidence;
  sampleSize: number;
  recurrenceCount: number;
  title: string;
  summary: string;
  evidenceRefs: ScribeEvidenceRef[];
  proposedChange?: ScribeProposedChange;
  relatedFindingIds: string[];
  corrections: ScribeFindingCorrection[];
  suppressedCount: number;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
  dismissedAt?: number;
}

export interface ScribeFindingsIndexEntry {
  id: string;
  scribeId: string;
  signatureKey?: string;
  status: ScribeFindingStatus;
  severity: ScribeFindingSeverity;
  category: ScribeFindingCategory;
  confidence: ScribeFindingConfidence;
  title: string;
  createdAt: number;
  updatedAt: number;
}

export interface ScribeFindingsIndexFile {
  version: 1;
  findings: Record<string, ScribeFindingsIndexEntry>;
}

// ── Validators ───────────────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Number.isSafeInteger(v) && v >= 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Number.isSafeInteger(v) && v >= 1;
}

function validateEvidenceRefsArray(
  raw: unknown,
  field: string,
  requiredNonEmpty: boolean,
  issues: ScribeValidationIssue[],
): ScribeEvidenceRef[] {
  if (!Array.isArray(raw)) {
    issues.push({ field, message: `${field} must be an array` });
    return [];
  }
  if (requiredNonEmpty && raw.length === 0) {
    issues.push({ field, message: `${field} must contain at least one evidence reference` });
    return [];
  }
  if (raw.length > MAX_EVIDENCE_REFS) {
    issues.push({ field, message: `${field} exceeds maximum length of ${MAX_EVIDENCE_REFS}` });
    return [];
  }

  const out: ScribeEvidenceRef[] = [];
  raw.forEach((item, idx) => {
    const pathPrefix = `${field}[${idx}]`;
    if (!isPlainObject(item)) {
      issues.push({ field: pathPrefix, message: 'Evidence reference must be an object' });
      return;
    }
    const ref: ScribeEvidenceRef = {};
    if (item.eventSeq !== undefined) {
      if (!isNonNegativeInt(item.eventSeq)) {
        issues.push({ field: `${pathPrefix}.eventSeq`, message: 'eventSeq must be a non-negative integer' });
      } else {
        ref.eventSeq = item.eventSeq;
      }
    }
    if (item.ts !== undefined) {
      if (typeof item.ts !== 'number' || !Number.isFinite(item.ts) || item.ts < 0) {
        issues.push({ field: `${pathPrefix}.ts`, message: 'ts must be a non-negative finite number' });
      } else {
        ref.ts = Math.trunc(item.ts);
      }
    }
    for (const strKey of ['eventId', 'episodeId', 'agentId', 'machineId', 'projectId'] as const) {
      const val = item[strKey];
      if (val !== undefined) {
        if (typeof val !== 'string' || !val.trim()) {
          issues.push({ field: `${pathPrefix}.${strKey}`, message: `${strKey} must be a non-empty string` });
        } else {
          ref[strKey] = val.trim().slice(0, 200);
        }
      }
    }
    for (const nullStrKey of ['provider', 'model', 'effort', 'contextWindow'] as const) {
      const val = item[nullStrKey];
      if (val !== undefined) {
        if (val === null) {
          ref[nullStrKey] = null;
        } else if (typeof val === 'string') {
          ref[nullStrKey] = val.trim().slice(0, 200);
        } else {
          issues.push({ field: `${pathPrefix}.${nullStrKey}`, message: `${nullStrKey} must be a string or null` });
        }
      }
    }
    if (item.excerpt !== undefined) {
      if (typeof item.excerpt !== 'string') {
        issues.push({ field: `${pathPrefix}.excerpt`, message: 'excerpt must be a string' });
      } else {
        ref.excerpt = item.excerpt.slice(0, MAX_EVIDENCE_EXCERPT_CHARS);
      }
    }

    const hasAnchor = ref.eventSeq !== undefined
      || ref.eventId !== undefined
      || ref.episodeId !== undefined
      || ref.agentId !== undefined
      || ref.machineId !== undefined;
    if (!hasAnchor) {
      issues.push({
        field: pathPrefix,
        message: 'Evidence reference must identify at least one of eventSeq, eventId, episodeId, agentId, or machineId',
      });
      return;
    }
    out.push(ref);
  });
  return out;
}

function validateProposedChange(
  raw: unknown,
  field: string,
  issues: ScribeValidationIssue[],
): ScribeProposedChange | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    issues.push({ field, message: 'proposedChange must be an object' });
    return undefined;
  }
  const target = raw.target;
  if (typeof target !== 'string' || !(PROPOSED_CHANGE_TARGETS as readonly string[]).includes(target)) {
    issues.push({
      field: `${field}.target`,
      message: `target must be one of ${PROPOSED_CHANGE_TARGETS.join(', ')}`,
    });
  }
  const summary = raw.summary;
  if (typeof summary !== 'string' || !summary.trim()) {
    issues.push({ field: `${field}.summary`, message: 'summary must be a non-empty string' });
  }
  let rationale: string | undefined;
  if (raw.rationale !== undefined) {
    if (typeof raw.rationale !== 'string') {
      issues.push({ field: `${field}.rationale`, message: 'rationale must be a string' });
    } else if (raw.rationale.trim()) {
      rationale = raw.rationale.trim().slice(0, MAX_NOTE_CHARS);
    }
  }
  if (issues.some((i) => i.field.startsWith(field))) return undefined;
  return {
    target: target as ScribeProposedChangeTarget,
    summary: (summary as string).trim().slice(0, MAX_SUMMARY_CHARS),
    ...(rationale !== undefined ? { rationale } : {}),
  };
}

export function validateEpisodeInput(raw: unknown): ScribeEpisodeInput {
  const issues: ScribeValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    throw new ScribeValidationError('Episode payload must be an object', [{ field: '$', message: 'Expected object' }]);
  }

  if (raw.schemaVersion !== SCRIBE_EPISODE_SCHEMA_VERSION) {
    issues.push({
      field: 'schemaVersion',
      message: `schemaVersion must be ${SCRIBE_EPISODE_SCHEMA_VERSION}`,
    });
  }

  let scribeId = '';
  if (typeof raw.scribeId !== 'string') {
    issues.push({ field: 'scribeId', message: 'scribeId must be a string' });
  } else {
    try {
      scribeId = validateScribeId(raw.scribeId, 'scribeId');
    } catch (err) {
      // telemetry-exempt: validation failure collected into structured ScribeValidationError
      issues.push({ field: 'scribeId', message: err instanceof Error ? err.message : 'Invalid scribeId' });
    }
  }

  if (!isPositiveInt(raw.pass)) {
    issues.push({ field: 'pass', message: 'pass must be a positive integer (>= 1)' });
  }

  if (!isNonNegativeInt(raw.cursorFrom)) {
    issues.push({ field: 'cursorFrom', message: 'cursorFrom must be a non-negative integer' });
  }
  if (!isNonNegativeInt(raw.cursorTo)) {
    issues.push({ field: 'cursorTo', message: 'cursorTo must be a non-negative integer' });
  }
  if (isNonNegativeInt(raw.cursorFrom) && isNonNegativeInt(raw.cursorTo) && raw.cursorTo < raw.cursorFrom) {
    issues.push({ field: 'cursorTo', message: 'cursorTo must be greater than or equal to cursorFrom' });
  }

  if (typeof raw.summary !== 'string' || !raw.summary.trim()) {
    issues.push({ field: 'summary', message: 'summary must be a non-empty string' });
  }

  const observedCounts: Record<string, number> = {};
  if (!isPlainObject(raw.observedCounts)) {
    issues.push({ field: 'observedCounts', message: 'observedCounts must be an object of numeric counts' });
  } else {
    const entries = Object.entries(raw.observedCounts);
    if (entries.length > MAX_OBSERVED_COUNT_KEYS) {
      issues.push({ field: 'observedCounts', message: `observedCounts has at most ${MAX_OBSERVED_COUNT_KEYS} keys` });
    }
    for (const [k, v] of entries) {
      if (!k.trim() || k.length > 64) {
        issues.push({ field: `observedCounts.${k}`, message: 'Count key must be 1..64 non-empty characters' });
        continue;
      }
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        issues.push({
          field: `observedCounts.${k}`,
          message: `Count value for "${k}" must be a finite non-negative number`,
        });
        continue;
      }
      observedCounts[k] = v;
    }
  }

  const openThreads: string[] = [];
  if (!Array.isArray(raw.openThreads)) {
    issues.push({ field: 'openThreads', message: 'openThreads must be an array of strings' });
  } else if (raw.openThreads.length > MAX_OPEN_THREADS) {
    issues.push({ field: 'openThreads', message: `openThreads exceeds maximum length of ${MAX_OPEN_THREADS}` });
  } else {
    raw.openThreads.forEach((item, idx) => {
      if (typeof item !== 'string' || !item.trim()) {
        issues.push({ field: `openThreads[${idx}]`, message: 'openThreads items must be non-empty strings' });
      } else {
        openThreads.push(item.trim().slice(0, MAX_THREAD_CHARS));
      }
    });
  }

  const evidenceRefs = validateEvidenceRefsArray(raw.evidenceRefs, 'evidenceRefs', false, issues);

  const findingIds: string[] = [];
  if (!Array.isArray(raw.findingIds)) {
    issues.push({ field: 'findingIds', message: 'findingIds must be an array of strings' });
  } else if (raw.findingIds.length > MAX_FINDING_IDS) {
    issues.push({ field: 'findingIds', message: `findingIds exceeds maximum length of ${MAX_FINDING_IDS}` });
  } else {
    raw.findingIds.forEach((item, idx) => {
      if (typeof item !== 'string') {
        issues.push({ field: `findingIds[${idx}]`, message: 'findingIds items must be strings' });
      } else {
        try {
          findingIds.push(validateScribeId(item, `findingIds[${idx}]`));
        } catch (err) {
          // telemetry-exempt: validation failure collected into structured ScribeValidationError
          issues.push({ field: `findingIds[${idx}]`, message: err instanceof Error ? err.message : 'Invalid findingId' });
        }
      }
    });
  }

  let workingNotes: string | undefined;
  if (raw.workingNotes !== undefined) {
    if (typeof raw.workingNotes !== 'string') {
      issues.push({ field: 'workingNotes', message: 'workingNotes must be a string' });
    } else {
      workingNotes = raw.workingNotes.slice(0, MAX_WORKING_NOTES_CHARS);
    }
  }

  if (issues.length > 0) {
    throw new ScribeValidationError(
      `Invalid episode payload: ${issues.map((i) => `${i.field}: ${i.message}`).join('; ')}`,
      issues,
    );
  }

  return {
    schemaVersion: SCRIBE_EPISODE_SCHEMA_VERSION,
    scribeId,
    pass: raw.pass as number,
    cursorFrom: raw.cursorFrom as number,
    cursorTo: raw.cursorTo as number,
    summary: (raw.summary as string).trim().slice(0, MAX_SUMMARY_CHARS),
    observedCounts,
    openThreads,
    evidenceRefs,
    findingIds,
    ...(workingNotes !== undefined ? { workingNotes } : {}),
  };
}

export function validateEmitFindingInput(raw: unknown): ScribeEmitFindingInput {
  const issues: ScribeValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    throw new ScribeValidationError('Finding payload must be an object', [{ field: '$', message: 'Expected object' }]);
  }

  let scribeId = '';
  if (typeof raw.scribeId !== 'string') {
    issues.push({ field: 'scribeId', message: 'scribeId must be a string' });
  } else {
    try {
      scribeId = validateScribeId(raw.scribeId, 'scribeId');
    } catch (err) {
      // telemetry-exempt: validation failure collected into structured ScribeValidationError
      issues.push({ field: 'scribeId', message: err instanceof Error ? err.message : 'Invalid scribeId' });
    }
  }

  let signatureKey: string | undefined;
  if (raw.signatureKey !== undefined) {
    if (typeof raw.signatureKey !== 'string' || !raw.signatureKey.trim()) {
      issues.push({ field: 'signatureKey', message: 'signatureKey must be a non-empty string when provided' });
    } else {
      signatureKey = raw.signatureKey.trim().toLowerCase().slice(0, MAX_SIGNATURE_KEY_CHARS);
    }
  }

  if (typeof raw.severity !== 'string' || !(FINDING_SEVERITIES as readonly string[]).includes(raw.severity)) {
    issues.push({ field: 'severity', message: `severity must be one of ${FINDING_SEVERITIES.join(', ')}` });
  }
  if (typeof raw.category !== 'string' || !(FINDING_CATEGORIES as readonly string[]).includes(raw.category)) {
    issues.push({ field: 'category', message: `category must be one of ${FINDING_CATEGORIES.join(', ')}` });
  }
  if (typeof raw.confidence !== 'string' || !(FINDING_CONFIDENCES as readonly string[]).includes(raw.confidence)) {
    issues.push({ field: 'confidence', message: `confidence must be one of ${FINDING_CONFIDENCES.join(', ')}` });
  }
  if (!isPositiveInt(raw.sampleSize)) {
    issues.push({ field: 'sampleSize', message: 'sampleSize must be an integer >= 1' });
  }
  if (typeof raw.title !== 'string' || !raw.title.trim()) {
    issues.push({ field: 'title', message: 'title must be a non-empty string' });
  }
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) {
    issues.push({ field: 'summary', message: 'summary must be a non-empty string' });
  }

  const evidenceRefs = validateEvidenceRefsArray(raw.evidenceRefs, 'evidenceRefs', true, issues);
  const proposedChange = validateProposedChange(raw.proposedChange, 'proposedChange', issues);

  let relatedFindingIds: string[] | undefined;
  if (raw.relatedFindingIds !== undefined) {
    if (!Array.isArray(raw.relatedFindingIds)) {
      issues.push({ field: 'relatedFindingIds', message: 'relatedFindingIds must be an array of strings' });
    } else if (raw.relatedFindingIds.length > MAX_RELATED_FINDING_IDS) {
      issues.push({ field: 'relatedFindingIds', message: `relatedFindingIds exceeds maximum length of ${MAX_RELATED_FINDING_IDS}` });
    } else {
      relatedFindingIds = [];
      raw.relatedFindingIds.forEach((item, idx) => {
        if (typeof item !== 'string') {
          issues.push({ field: `relatedFindingIds[${idx}]`, message: 'relatedFindingIds items must be strings' });
        } else {
          try {
            relatedFindingIds!.push(validateScribeId(item, `relatedFindingIds[${idx}]`));
          } catch (err) {
            // telemetry-exempt: validation failure collected into structured ScribeValidationError
            issues.push({ field: `relatedFindingIds[${idx}]`, message: err instanceof Error ? err.message : 'Invalid findingId' });
          }
        }
      });
    }
  }

  if (raw.materialNewEvidence !== undefined && typeof raw.materialNewEvidence !== 'boolean') {
    issues.push({ field: 'materialNewEvidence', message: 'materialNewEvidence must be a boolean' });
  }

  if (issues.length > 0) {
    throw new ScribeValidationError(
      `Invalid finding payload: ${issues.map((i) => `${i.field}: ${i.message}`).join('; ')}`,
      issues,
    );
  }

  return {
    scribeId,
    ...(signatureKey !== undefined ? { signatureKey } : {}),
    severity: raw.severity as ScribeFindingSeverity,
    category: raw.category as ScribeFindingCategory,
    confidence: raw.confidence as ScribeFindingConfidence,
    sampleSize: raw.sampleSize as number,
    title: (raw.title as string).trim().slice(0, MAX_TITLE_CHARS),
    summary: (raw.summary as string).trim().slice(0, MAX_SUMMARY_CHARS),
    evidenceRefs,
    ...(proposedChange !== undefined ? { proposedChange } : {}),
    ...(relatedFindingIds !== undefined ? { relatedFindingIds } : {}),
    ...(raw.materialNewEvidence === true ? { materialNewEvidence: true } : {}),
  };
}

export function validateUpdateFindingInput(raw: unknown): ScribeUpdateFindingInput {
  const issues: ScribeValidationIssue[] = [];
  if (!isPlainObject(raw)) {
    throw new ScribeValidationError('Finding update payload must be an object', [{ field: '$', message: 'Expected object' }]);
  }

  // Enforce append-only epistemic discipline: prior title/summary must never be silently overwritten.
  if ('title' in raw && raw.title !== undefined) {
    issues.push({
      field: 'title',
      message: 'Original finding title is immutable; append a correction via corrections[] instead',
    });
  }
  if ('summary' in raw && raw.summary !== undefined) {
    issues.push({
      field: 'summary',
      message: 'Original finding summary is immutable; append a correction via correction instead',
    });
  }

  let findingId = '';
  if (typeof raw.findingId !== 'string') {
    issues.push({ field: 'findingId', message: 'findingId must be a string' });
  } else {
    try {
      findingId = validateScribeId(raw.findingId, 'findingId');
    } catch (err) {
      // telemetry-exempt: validation failure collected into structured ScribeValidationError
      issues.push({ field: 'findingId', message: err instanceof Error ? err.message : 'Invalid findingId' });
    }
  }

  if (raw.status !== undefined && (typeof raw.status !== 'string' || !(FINDING_STATUSES as readonly string[]).includes(raw.status))) {
    issues.push({ field: 'status', message: `status must be one of ${FINDING_STATUSES.join(', ')}` });
  }
  if (raw.severity !== undefined && (typeof raw.severity !== 'string' || !(FINDING_SEVERITIES as readonly string[]).includes(raw.severity))) {
    issues.push({ field: 'severity', message: `severity must be one of ${FINDING_SEVERITIES.join(', ')}` });
  }
  if (raw.confidence !== undefined && (typeof raw.confidence !== 'string' || !(FINDING_CONFIDENCES as readonly string[]).includes(raw.confidence))) {
    issues.push({ field: 'confidence', message: `confidence must be one of ${FINDING_CONFIDENCES.join(', ')}` });
  }
  if (raw.addSampleSize !== undefined && !isPositiveInt(raw.addSampleSize)) {
    issues.push({ field: 'addSampleSize', message: 'addSampleSize must be an integer >= 1' });
  }
  if (raw.incrementRecurrence !== undefined && typeof raw.incrementRecurrence !== 'boolean') {
    issues.push({ field: 'incrementRecurrence', message: 'incrementRecurrence must be a boolean' });
  }

  const addEvidenceRefs = raw.addEvidenceRefs !== undefined
    ? validateEvidenceRefsArray(raw.addEvidenceRefs, 'addEvidenceRefs', false, issues)
    : undefined;

  let addRelatedFindingIds: string[] | undefined;
  if (raw.addRelatedFindingIds !== undefined) {
    if (!Array.isArray(raw.addRelatedFindingIds)) {
      issues.push({ field: 'addRelatedFindingIds', message: 'addRelatedFindingIds must be an array of strings' });
    } else if (raw.addRelatedFindingIds.length > MAX_RELATED_FINDING_IDS) {
      issues.push({ field: 'addRelatedFindingIds', message: `addRelatedFindingIds exceeds max length of ${MAX_RELATED_FINDING_IDS}` });
    } else {
      addRelatedFindingIds = [];
      raw.addRelatedFindingIds.forEach((item, idx) => {
        if (typeof item !== 'string') {
          issues.push({ field: `addRelatedFindingIds[${idx}]`, message: 'Items must be strings' });
        } else {
          try {
            addRelatedFindingIds!.push(validateScribeId(item, `addRelatedFindingIds[${idx}]`));
          } catch (err) {
            // telemetry-exempt: validation failure collected into structured ScribeValidationError
            issues.push({ field: `addRelatedFindingIds[${idx}]`, message: err instanceof Error ? err.message : 'Invalid findingId' });
          }
        }
      });
    }
  }

  const proposedChange = validateProposedChange(raw.proposedChange, 'proposedChange', issues);

  let correction: string | undefined;
  if (raw.correction !== undefined) {
    if (typeof raw.correction !== 'string' || !raw.correction.trim()) {
      issues.push({ field: 'correction', message: 'correction must be a non-empty string' });
    } else {
      correction = raw.correction.trim().slice(0, MAX_NOTE_CHARS);
    }
  }

  const hasAnyMutation = raw.status !== undefined
    || raw.severity !== undefined
    || raw.confidence !== undefined
    || raw.addSampleSize !== undefined
    || raw.incrementRecurrence === true
    || (addEvidenceRefs && addEvidenceRefs.length > 0)
    || (addRelatedFindingIds && addRelatedFindingIds.length > 0)
    || proposedChange !== undefined
    || correction !== undefined;
  if (!hasAnyMutation && issues.length === 0) {
    issues.push({ field: '$', message: 'Update must specify at least one field to update' });
  }

  if (issues.length > 0) {
    throw new ScribeValidationError(
      `Invalid finding update payload: ${issues.map((i) => `${i.field}: ${i.message}`).join('; ')}`,
      issues,
    );
  }

  return {
    findingId,
    ...(raw.status !== undefined ? { status: raw.status as ScribeFindingStatus } : {}),
    ...(raw.severity !== undefined ? { severity: raw.severity as ScribeFindingSeverity } : {}),
    ...(raw.confidence !== undefined ? { confidence: raw.confidence as ScribeFindingConfidence } : {}),
    ...(raw.addSampleSize !== undefined ? { addSampleSize: raw.addSampleSize as number } : {}),
    ...(raw.incrementRecurrence !== undefined ? { incrementRecurrence: raw.incrementRecurrence as boolean } : {}),
    ...(addEvidenceRefs !== undefined ? { addEvidenceRefs } : {}),
    ...(addRelatedFindingIds !== undefined ? { addRelatedFindingIds } : {}),
    ...(proposedChange !== undefined ? { proposedChange } : {}),
    ...(correction !== undefined ? { correction } : {}),
  };
}
