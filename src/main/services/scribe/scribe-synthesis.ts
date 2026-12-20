/**
 * Scribe Tier 2 Zero-Token Synthesis & Calibration Core (#4758 PR A, docs/scribe.md §7).
 *
 * Pure host-side, zero-token foundations for cross-scribe synthesis and
 * observational Auto calibration:
 * - Host-side blinding & unblinding (`ScribeBlindingSession`): strips or aliases
 *   provider, model, canonicalModelId, agentId, effort, and contextWindow across
 *   evidence refs, calibration buckets, episodes, findings, and prose, restoring
 *   real identities strictly on the host.
 * - Complete cross-scribe denominators (`computeCrossScribeDenominators`).
 * - Host-stamped observational Auto calibration (`buildObservationalCalibrationReport`)
 *   complementing #2886 without replacing quota/burn math or mutating presets.
 * - Spend formatting (`formatSynthesisSpend`) keeping absent metrics `'unknown'`
 *   (never `0`).
 * - Model-family rotation (`modelFamilyOf`, `buildRotatedProviderOrder`).
 * - 2+ recurrence skill/instruction/preset proposal extraction & validation
 *   (`extractRecurringProposalCandidates`, `validateSynthesisProposals`), strictly
 *   `applyMode: 'proposal_only'`, `requiresUserApproval: true`, `autoApplied: false`,
 *   and `memoryMutated: false`.
 * - Zero-token read-only cross-scribe summary (`getScribeCalibrationSummary`).
 *
 * Contains NO token-spending judge/shadow launcher and NO spending settings.
 */

import type { HelperEvalRollupSummary } from '../../../shared/helper-evals';
import type { HelperTaskProfile } from '../../../shared/telemetry/helper-usage-contract';
import { getHelperEvalRollup } from '../helper-evals-rollup';
import type { HelperEvalsStore } from '../helper-evals-store';
import { validateScribeId } from './scribe-paths';
import { scrubScribeText, scrubScribeValue } from './scribe-scrubber';
import { getScribeStore, type ScribeStore } from './scribe-store';
import type {
  ScribeEpisode,
  ScribeEvidenceRef,
  ScribeFinding,
  ScribeFindingCategory,
  ScribeFindingConfidence,
  ScribeProposedChange,
  ScribeRawRecord,
  ScribeRecord,
} from './scribe-types';

// ── Constants & Caps ─────────────────────────────────────────────────────────

export const MIN_RECURRING_PROPOSAL_SAMPLES = 2;
export const MAX_SYNTHESIS_RAW_RECORDS = 500;
export const MAX_SYNTHESIS_EPISODES = 200;
export const MAX_SYNTHESIS_FINDINGS = 200;

export const BLINDING_LIMITATION_NOTE =
  'Host-side alias blinding replaces provider, model, agent identity, effort, and context window metadata with opaque labels (Candidate A/B, Agent 1/2) to reduce self-preference bias; it does not provide cryptographic concealment against provider-specific tool idioms or error strings, and a read-only sandbox does not hide host files on disk outside the judge working directory.';

// ── Public Contract Types ────────────────────────────────────────────────────

export type SpendDisplayValue = number | 'unknown';

export interface ScribeSynthesisSpendDisplay {
  inputTokens: SpendDisplayValue;
  cachedInputTokens: SpendDisplayValue;
  cacheWriteTokens: SpendDisplayValue;
  outputTokens: SpendDisplayValue;
  reasoningTokens: SpendDisplayValue;
  totalKnownTokens: SpendDisplayValue;
  turns: number;
  durationMs: SpendDisplayValue;
}

export interface BlindingAliasMapping {
  alias: string;
  provider: string | null;
  model: string | null;
  canonicalModelId: string | null;
}

export interface BlindingAgentMapping {
  alias: string;
  agentId: string;
  displayName?: string;
}

export interface BlindedCrossScribeDenominators {
  totalScribes: number;
  totalPasses: number;
  totalRawEvents: number;
  totalTurns: number;
  completedTurns: number;
  failedTurns: number;
  waitingEvents: number;
  errorEvents: number;
  stallEvents: number;
  helperSnapshots: number;
  totalFindings: number;
  openFindings: number;
  confirmedFindings: number;
  hypothesisFindings: number;
  byProject: Record<string, { turns: number; failures: number; errors: number; waiting: number }>;
  byAgent: Record<string, { turns: number; failures: number; errors: number; waiting: number }>;
}

export interface CrossScribeDenominators {
  totalScribes: number;
  totalPasses: number;
  totalRawEvents: number;
  totalTurns: number;
  completedTurns: number;
  failedTurns: number;
  waitingEvents: number;
  errorEvents: number;
  stallEvents: number;
  helperSnapshots: number;
  totalFindings: number;
  openFindings: number;
  confirmedFindings: number;
  hypothesisFindings: number;
  byProject: Record<string, { turns: number; failures: number; errors: number; waiting: number }>;
  byAgent: Record<string, { turns: number; failures: number; errors: number; waiting: number }>;
}

export interface ObservationalModelBucket {
  key: string;
  provider: string | null;
  model: string | null;
  canonicalModelId: string | null;
  effort: string | null;
  contextWindow: string | null;
  routingMode: string | null;
  sampleSize: number;
  totalTurns: number;
  completedTurns: number;
  failedTurns: number;
  failureRate: number | null;
  waitingEvents: number;
  errorEvents: number;
  helperSnapshots: number;
  findingsByCategory: Partial<Record<ScribeFindingCategory, number>>;
  spend: ScribeSynthesisSpendDisplay;
}

/**
 * Blinded calibration bucket sent to a judge: strips provider, model,
 * canonicalModelId, effort, and contextWindow so none can fingerprint the model.
 */
export interface BlindedObservationalModelBucket {
  candidateLabel: string;
  effort: null;
  contextWindow: null;
  routingMode: string | null;
  sampleSize: number;
  totalTurns: number;
  completedTurns: number;
  failedTurns: number;
  failureRate: number | null;
  waitingEvents: number;
  errorEvents: number;
  helperSnapshots: number;
  findingsByCategory: Partial<Record<ScribeFindingCategory, number>>;
  spend: ScribeSynthesisSpendDisplay;
}

export interface BlindedScribeEpisode {
  id: string;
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
}

export interface BlindedScribeFinding {
  id: string;
  scribeId: string;
  status: ScribeFinding['status'];
  severity: ScribeFinding['severity'];
  category: ScribeFindingCategory;
  confidence: ScribeFindingConfidence;
  sampleSize: number;
  recurrenceCount: number;
  title: string;
  summary: string;
  evidenceRefs: ScribeEvidenceRef[];
  proposedChange?: ScribeProposedChange;
  relatedFindingIds: string[];
  corrections: Array<{ ts: number; note: string; authorAlias?: string }>;
}

export interface CalibrationObservation {
  id: string;
  bucketKey: string;
  provider: string | null;
  model: string | null;
  canonicalModelId: string | null;
  effort: string | null;
  confidence: ScribeFindingConfidence;
  sampleSize: number;
  summary: string;
  evidenceRefs: ScribeEvidenceRef[];
  applyMode: 'proposal_only';
  requiresUserApproval: true;
  autoApplied: false;
  complementsAutoBurnForecast: true;
}

export interface ObservationalCalibrationReport {
  generatedAt: number;
  denominators: CrossScribeDenominators;
  buckets: ObservationalModelBucket[];
  observations: CalibrationObservation[];
  complementsAutoBurnForecast: true;
  autoApplied: false;
  memoryMutated: false;
}

export interface RecurringProposalCandidate {
  key: string;
  target: ScribeProposedChange['target'];
  category: ScribeFindingCategory;
  confidence: ScribeFindingConfidence;
  sampleSize: number;
  recurrenceCount: number;
  summary: string;
  rationale?: string;
  findingIds: string[];
  evidenceRefs: ScribeEvidenceRef[];
  applyMode: 'proposal_only';
  requiresUserApproval: true;
  autoApplied: false;
}

export interface RawSynthesisProposalInput {
  target: ScribeProposedChange['target'];
  summary: string;
  rationale?: string;
  confidence?: ScribeFindingConfidence;
  sampleSize?: number;
  evidenceRefs?: ScribeEvidenceRef[];
}

export interface SynthesisProposalItem {
  target: ScribeProposedChange['target'];
  summary: string;
  rationale?: string;
  confidence: ScribeFindingConfidence;
  sampleSize: number;
  evidenceRefs: ScribeEvidenceRef[];
  applyMode: 'proposal_only';
  requiresUserApproval: true;
  autoApplied: false;
}

export interface ScribeSynthesisFilters {
  scribeIds?: string[];
  projectId?: string;
  targetAgentId?: string;
  machineId?: string;
  fromTs?: number;
  toTs?: number;
  /** Optional additive read-only bridge (#5937): include local zero-token helper eval rollup. */
  includeHelperEvals?: boolean;
  /** Optional helper task profile filter when `includeHelperEvals` is true. */
  taskProfile?: HelperTaskProfile;
}

export interface ScribeCalibrationSummaryResult {
  denominators: CrossScribeDenominators;
  calibration: ObservationalCalibrationReport;
  recurringProposals: RecurringProposalCandidate[];
  helperEvals?: HelperEvalRollupSummary;
  applyMode: 'proposal_only';
  autoApplied: false;
  memoryMutated: false;
}

// ── Spend Formatting (usage-attribution.md: absent -> 'unknown', never 0) ────

function spendField(value: number | null | undefined): SpendDisplayValue {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'unknown';
  return Math.trunc(value);
}

export function formatSynthesisSpend(input: {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  cacheWriteTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  turns?: number;
  durationMs?: number | null;
}): ScribeSynthesisSpendDisplay {
  const inputTokens = spendField(input.inputTokens);
  const cachedInputTokens = spendField(input.cachedInputTokens);
  const cacheWriteTokens = spendField(input.cacheWriteTokens);
  const outputTokens = spendField(input.outputTokens);
  const reasoningTokens = spendField(input.reasoningTokens);
  const numericParts = [inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens]
    .filter((v): v is number => typeof v === 'number');
  const totalKnownTokens: SpendDisplayValue =
    numericParts.length > 0 ? numericParts.reduce((a, b) => a + b, 0) : 'unknown';
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalKnownTokens,
    turns: typeof input.turns === 'number' && Number.isFinite(input.turns) && input.turns >= 0 ? Math.trunc(input.turns) : 0,
    durationMs: spendField(input.durationMs),
  };
}

function addNullable(a: number | null, b: number | null | undefined): number | null {
  if (typeof b !== 'number' || !Number.isFinite(b) || b < 0) return a;
  const clean = Math.trunc(b);
  return a === null ? clean : a + clean;
}

// ── Model-Family Rotation (Bias Mitigation) ──────────────────────────────────

export function modelFamilyOf(provider: string | null | undefined): string {
  const norm = (provider ?? '').trim().toLowerCase();
  if (!norm) return 'unknown';
  if (norm === 'claude-code' || norm.includes('claude') || norm.includes('anthropic')) return 'anthropic';
  if (norm === 'codex-cli' || norm.includes('codex') || norm.includes('openai')) return 'openai';
  if (norm === 'github-copilot' || norm.includes('copilot')) return 'copilot';
  if (norm.includes('gemini') || norm.includes('google') || norm.includes('antigravity')) return 'google';
  return norm;
}

/**
 * Compute deterministic rotation order across eligible enabled providers,
 * preferring a different model family than `lastProvider` whenever multiple
 * families are available. Validates `preferredProvider` strictly against
 * `eligibleProviders` (throwing when an unknown/disabled provider is requested).
 */
export function buildRotatedProviderOrder(
  eligibleProviders: readonly string[],
  lastProvider: string | null,
  preferredProvider?: string,
): string[] {
  const unique: string[] = [];
  for (const raw of eligibleProviders) {
    const p = raw.trim();
    if (p && !unique.includes(p)) unique.push(p);
  }

  if (preferredProvider !== undefined) {
    const trimmed = preferredProvider.trim();
    if (!trimmed || !unique.includes(trimmed)) {
      throw new Error(
        `Preferred provider "${preferredProvider}" is not among enabled eligible providers (${unique.join(', ') || 'none'}).`,
      );
    }
    return [trimmed, ...unique.filter((p) => p !== trimmed)];
  }

  if (unique.length <= 1 || !lastProvider) return unique;

  const lastIdx = unique.indexOf(lastProvider);
  const lastFamily = modelFamilyOf(lastProvider);
  const rotated = lastIdx >= 0
    ? [...unique.slice(lastIdx + 1), ...unique.slice(0, lastIdx + 1)]
    : [...unique];

  // Prioritize providers from a different model family than the last judge run.
  const otherFamilies = rotated.filter((p) => modelFamilyOf(p) !== lastFamily);
  const sameFamily = rotated.filter((p) => modelFamilyOf(p) === lastFamily);
  return [...otherFamilies, ...sameFamily];
}

// ── Host-Side Blinding & Unblinding ──────────────────────────────────────────

function candidateLabelForIndex(index: number): string {
  let n = index;
  let letters = '';
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return `Candidate ${letters}`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Known provider and bare model-family tokens scrubbed from blinded prose even before explicit registration. */
const GENERIC_PROVIDER_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:claude-code|codex-cli|github-copilot|anthropic|openai|copilot|antigravity)\b/gi,
  /\b(?:claude-[a-z0-9._-]+|gpt-[0-9][a-z0-9._-]*|o[134]-[a-z0-9._-]+|gemini-[a-z0-9._-]+)\b/gi,
  /\b(?:sonnet|opus|haiku|codex|gemini|gpt|claude|o1|o3|o4)\b/gi,
];

export class ScribeBlindingSession {
  private readonly keyToAlias = new Map<string, BlindingAliasMapping>();
  private readonly aliasToMapping = new Map<string, BlindingAliasMapping>();
  private readonly tokenToAlias = new Map<string, string>();
  private readonly tokenOwners = new Map<string, Set<string>>();
  private readonly agentIdToAlias = new Map<string, string>();
  private readonly aliasToAgentId = new Map<string, string>();
  private readonly agentDisplayNames = new Map<string, string>();
  private readonly scribeIdToAlias = new Map<string, string>();
  private readonly aliasToScribeId = new Map<string, string>();
  private readonly projectIdToAlias = new Map<string, string>();
  private readonly aliasToProjectId = new Map<string, string>();
  private readonly eventIdToAlias = new Map<string, string>();
  private readonly aliasToEventId = new Map<string, string>();
  private readonly refOriginals = new Map<string, { effort?: string | null; contextWindow?: string | null }>();
  private nextCandidateIndex = 0;
  private nextAgentIndex = 1;
  private nextScribeIndex = 1;
  private nextProjectIndex = 1;
  private nextEventIndex = 1;

  private normalizedKey(identity: {
    provider?: string | null;
    model?: string | null;
    canonicalModelId?: string | null;
  }): string {
    const provider = (identity.provider ?? '').trim().toLowerCase() || 'unknown';
    const model = (identity.canonicalModelId ?? identity.model ?? '').trim().toLowerCase() || 'unknown';
    return `${provider}::${model}`;
  }

  private registerCandidateToken(
    token: string | null | undefined,
    alias: string,
    sharedPlaceholder: string,
  ): void {
    if (!token) return;
    const lower = token.trim().toLowerCase();
    if (lower.length < 3) return;
    let owners = this.tokenOwners.get(lower);
    if (!owners) {
      owners = new Set<string>();
      this.tokenOwners.set(lower, owners);
    }
    owners.add(alias);
    if (owners.size > 1) {
      // Shared provider/model token across multiple candidates: never mislabel as Candidate A.
      this.tokenToAlias.set(lower, sharedPlaceholder);
    } else if (!this.tokenToAlias.has(lower)) {
      this.tokenToAlias.set(lower, alias);
    }
  }

  aliasFor(identity: {
    provider?: string | null;
    model?: string | null;
    canonicalModelId?: string | null;
  }): string {
    const key = this.normalizedKey(identity);
    const provider = identity.provider?.trim() || null;
    const model = identity.model?.trim() || null;
    const canonicalModelId = identity.canonicalModelId?.trim() || null;

    const existing = this.keyToAlias.get(key);
    if (existing) {
      if (provider && canonicalModelId) this.registerCandidateToken(`${provider}/${canonicalModelId}`, existing.alias, '[blinded-model]');
      if (provider && model) this.registerCandidateToken(`${provider}/${model}`, existing.alias, '[blinded-model]');
      this.registerCandidateToken(canonicalModelId, existing.alias, '[blinded-model]');
      this.registerCandidateToken(model, existing.alias, '[blinded-model]');
      this.registerCandidateToken(provider, existing.alias, '[blinded-provider]');
      return existing.alias;
    }

    const alias = candidateLabelForIndex(this.nextCandidateIndex++);
    const entry: BlindingAliasMapping = {
      alias,
      provider,
      model,
      canonicalModelId,
    };
    this.keyToAlias.set(key, entry);
    this.aliasToMapping.set(alias, entry);

    // Register compound `provider/model` tokens first (longest-match wins in blindText),
    // then individual model and provider tokens (shared providers degrade to `[blinded-provider]`).
    if (provider && canonicalModelId) this.registerCandidateToken(`${provider}/${canonicalModelId}`, alias, '[blinded-model]');
    if (provider && model) this.registerCandidateToken(`${provider}/${model}`, alias, '[blinded-model]');
    this.registerCandidateToken(canonicalModelId, alias, '[blinded-model]');
    this.registerCandidateToken(model, alias, '[blinded-model]');
    this.registerCandidateToken(provider, alias, '[blinded-provider]');
    return alias;
  }

  agentAliasFor(agentId: string, displayName?: string): string {
    const trimmed = agentId.trim();
    let alias = this.agentIdToAlias.get(trimmed);
    if (!alias) {
      alias = `Agent ${this.nextAgentIndex++}`;
      this.agentIdToAlias.set(trimmed, alias);
      this.aliasToAgentId.set(alias, trimmed);
      if (trimmed.length >= 2 && !this.tokenToAlias.has(trimmed.toLowerCase())) {
        this.tokenToAlias.set(trimmed.toLowerCase(), alias);
      }
    }
    if (displayName) {
      this.registerAgentDisplayName(trimmed, displayName);
    }
    return alias;
  }

  /** Register an agent's human display name so prose mentions are blinded to the same `Agent N` alias. */
  registerAgentDisplayName(agentId: string, displayName: string): string {
    const alias = this.agentAliasFor(agentId);
    const cleanName = displayName.trim();
    if (cleanName.length >= 2) {
      this.agentDisplayNames.set(agentId.trim(), cleanName);
      if (!this.tokenToAlias.has(cleanName.toLowerCase())) {
        this.tokenToAlias.set(cleanName.toLowerCase(), alias);
      }
    }
    return alias;
  }

  scribeAliasFor(scribeId: string): string {
    const trimmed = scribeId.trim();
    const existing = this.scribeIdToAlias.get(trimmed);
    if (existing) return existing;
    const alias = `Scribe ${this.nextScribeIndex++}`;
    this.scribeIdToAlias.set(trimmed, alias);
    this.aliasToScribeId.set(alias, trimmed);
    if (trimmed.length >= 2 && !this.tokenToAlias.has(trimmed.toLowerCase())) {
      this.tokenToAlias.set(trimmed.toLowerCase(), alias);
    }
    return alias;
  }

  projectAliasFor(projectId: string): string {
    const trimmed = projectId.trim();
    const existing = this.projectIdToAlias.get(trimmed);
    if (existing) return existing;
    const alias = `Project ${this.nextProjectIndex++}`;
    this.projectIdToAlias.set(trimmed, alias);
    this.aliasToProjectId.set(alias, trimmed);
    if (trimmed.length >= 2 && !this.tokenToAlias.has(trimmed.toLowerCase())) {
      this.tokenToAlias.set(trimmed.toLowerCase(), alias);
    }
    return alias;
  }

  eventAliasFor(eventId: string): string {
    const trimmed = eventId.trim();
    const existing = this.eventIdToAlias.get(trimmed);
    if (existing) return existing;
    const alias = `Event ${this.nextEventIndex++}`;
    this.eventIdToAlias.set(trimmed, alias);
    this.aliasToEventId.set(alias, trimmed);
    if (trimmed.length >= 2 && !this.tokenToAlias.has(trimmed.toLowerCase())) {
      this.tokenToAlias.set(trimmed.toLowerCase(), alias);
    }
    return alias;
  }

  /**
   * Replace known provider, model, and agent identifiers in prose with opaque
   * labels, and scrub any residual unregistered provider/model tokens.
   */
  blindText(text: string): string {
    if (!text) return text;
    let out = text;
    if (this.tokenToAlias.size > 0) {
      const tokens = [...this.tokenToAlias.entries()].sort((a, b) => b[0].length - a[0].length);
      for (const [tokenLower, alias] of tokens) {
        const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(tokenLower)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'gi');
        out = out.replace(re, alias);
      }
    }
    for (const pattern of GENERIC_PROVIDER_PATTERNS) {
      out = out.replace(pattern, '[blinded-model]');
    }
    return out;
  }

  /**
   * Strip or alias every identifying field from an evidence ref:
   * provider -> Candidate X, model -> null, effort -> null, contextWindow -> null,
   * agentId -> Agent N, projectId -> Project N, eventId -> Event N, and blind excerpt prose.
   */
  blindEvidenceRef(ref: ScribeEvidenceRef): ScribeEvidenceRef {
    const hasModelIdentity = Boolean(ref.provider || ref.model);
    const candidateAlias = hasModelIdentity
      ? this.aliasFor({ provider: ref.provider, model: ref.model })
      : undefined;
    const agentAlias = ref.agentId ? this.agentAliasFor(ref.agentId) : undefined;
    const projectAlias = ref.projectId ? this.projectAliasFor(ref.projectId) : undefined;
    const eventAlias = ref.eventId ? this.eventAliasFor(ref.eventId) : undefined;

    if (ref.eventSeq !== undefined && (ref.effort || ref.contextWindow)) {
      const refKey = `${ref.eventSeq}:${candidateAlias ?? ''}:${agentAlias ?? ''}`;
      this.refOriginals.set(refKey, { effort: ref.effort ?? null, contextWindow: ref.contextWindow ?? null });
    }

    const out: ScribeEvidenceRef = {
      ...(ref.eventSeq !== undefined ? { eventSeq: ref.eventSeq } : {}),
      ...(eventAlias ? { eventId: eventAlias } : {}),
      ...(ref.episodeId ? { episodeId: ref.episodeId } : {}),
      ...(ref.ts !== undefined ? { ts: ref.ts } : {}),
      ...(agentAlias ? { agentId: agentAlias } : {}),
      ...(projectAlias ? { projectId: projectAlias } : {}),
      ...(candidateAlias ? { provider: candidateAlias } : {}),
      model: null,
      effort: null,
      contextWindow: null,
      ...(ref.excerpt ? { excerpt: this.blindText(ref.excerpt) } : {}),
    };
    return out;
  }

  /**
   * Blind a calibration bucket: strips provider, model, canonicalModelId, effort,
   * and contextWindow so effort/window fingerprints cannot reveal the model.
   */
  blindCalibrationBucket(bucket: ObservationalModelBucket): BlindedObservationalModelBucket {
    const candidateLabel = this.aliasFor({
      provider: bucket.provider,
      model: bucket.model,
      canonicalModelId: bucket.canonicalModelId,
    });
    return {
      candidateLabel,
      effort: null,
      contextWindow: null,
      routingMode: bucket.routingMode,
      sampleSize: bucket.sampleSize,
      totalTurns: bucket.totalTurns,
      completedTurns: bucket.completedTurns,
      failedTurns: bucket.failedTurns,
      failureRate: bucket.failureRate,
      waitingEvents: bucket.waitingEvents,
      errorEvents: bucket.errorEvents,
      helperSnapshots: bucket.helperSnapshots,
      findingsByCategory: { ...bucket.findingsByCategory },
      spend: { ...bucket.spend },
    };
  }

  /** Blind an episode completely: scrubs secrets and aliases scribeId/projectId/eventId/agentId/provider/model. */
  blindEpisode(ep: ScribeEpisode): BlindedScribeEpisode {
    const scrubbed = scrubScribeValue(ep).value;
    const scribeAlias = this.scribeAliasFor(scrubbed.scribeId);
    // Register refs first so agent/provider/model/project/event tokens inside summary/openThreads get aliased cleanly.
    const evidenceRefs = scrubbed.evidenceRefs.map((r) => this.blindEvidenceRef(r));
    return {
      id: scrubbed.id,
      scribeId: scribeAlias,
      pass: scrubbed.pass,
      ts: scrubbed.ts,
      cursorFrom: scrubbed.cursorFrom,
      cursorTo: scrubbed.cursorTo,
      summary: this.blindText(scrubbed.summary),
      observedCounts: { ...scrubbed.observedCounts },
      openThreads: scrubbed.openThreads.map((t) => this.blindText(t)),
      evidenceRefs,
      findingIds: [...scrubbed.findingIds],
    };
  }

  /** Blind a finding completely: scrubs secrets and aliases scribeId/projectId/eventId/agentId/provider/model. */
  blindFinding(finding: ScribeFinding): BlindedScribeFinding {
    const scrubbed = scrubScribeValue(finding).value;
    const scribeAlias = this.scribeAliasFor(scrubbed.scribeId);
    const evidenceRefs = scrubbed.evidenceRefs.map((r) => this.blindEvidenceRef(r));
    return {
      id: scrubbed.id,
      scribeId: scribeAlias,
      status: scrubbed.status,
      severity: scrubbed.severity,
      category: scrubbed.category,
      confidence: scrubbed.confidence,
      sampleSize: scrubbed.sampleSize,
      recurrenceCount: scrubbed.recurrenceCount,
      title: this.blindText(scrubbed.title),
      summary: this.blindText(scrubbed.summary),
      evidenceRefs,
      ...(scrubbed.proposedChange
        ? {
            proposedChange: {
              target: scrubbed.proposedChange.target,
              summary: this.blindText(scrubbed.proposedChange.summary),
              ...(scrubbed.proposedChange.rationale
                ? { rationale: this.blindText(scrubbed.proposedChange.rationale) }
                : {}),
            },
          }
        : {}),
      relatedFindingIds: [...scrubbed.relatedFindingIds],
      corrections: scrubbed.corrections.map((c) => ({
        ts: c.ts,
        note: this.blindText(c.note),
        ...(c.authorId ? { authorAlias: this.agentAliasFor(c.authorId) } : {}),
      })),
    };
  }

  /** Blind denominator maps so real projectIds and agentIds never leak in `byProject` / `byAgent`. */
  blindDenominators(denominators: CrossScribeDenominators): BlindedCrossScribeDenominators {
    const byProject: Record<string, { turns: number; failures: number; errors: number; waiting: number }> = {};
    for (const [projectId, counts] of Object.entries(denominators.byProject)) {
      byProject[this.projectAliasFor(projectId)] = { ...counts };
    }
    const byAgent: Record<string, { turns: number; failures: number; errors: number; waiting: number }> = {};
    for (const [agentId, counts] of Object.entries(denominators.byAgent)) {
      byAgent[this.agentAliasFor(agentId)] = { ...counts };
    }
    return {
      ...denominators,
      byProject,
      byAgent,
    };
  }

  /** Restore real provider/model, agent, scribe, project, and event identities strictly on the host. */
  unblindText(text: string): string {
    if (!text) return text;
    let out = text;
    if (this.aliasToMapping.size > 0) {
      const entries = [...this.aliasToMapping.entries()].sort((a, b) => b[0].length - a[0].length);
      for (const [alias, mapping] of entries) {
        const realLabel = [mapping.provider, mapping.canonicalModelId ?? mapping.model]
          .filter(Boolean)
          .join('/');
        if (!realLabel) continue;
        const re = new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'g');
        out = out.replace(re, realLabel);
      }
    }
    for (const map of [this.aliasToAgentId, this.aliasToScribeId, this.aliasToProjectId, this.aliasToEventId]) {
      if (map.size === 0) continue;
      const entries = [...map.entries()].sort((a, b) => b[0].length - a[0].length);
      for (const [alias, realValue] of entries) {
        const re = new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'g');
        out = out.replace(re, realValue);
      }
    }
    return out;
  }

  unblindEvidenceRefs(refs: readonly ScribeEvidenceRef[]): ScribeEvidenceRef[] {
    return refs.map((ref) => {
      const modelMapping = ref.provider ? this.aliasToMapping.get(ref.provider) : undefined;
      const realAgentId = ref.agentId ? (this.aliasToAgentId.get(ref.agentId) ?? ref.agentId) : undefined;
      const realProjectId = ref.projectId ? (this.aliasToProjectId.get(ref.projectId) ?? ref.projectId) : undefined;
      const realEventId = ref.eventId ? (this.aliasToEventId.get(ref.eventId) ?? ref.eventId) : undefined;
      const origMeta = ref.eventSeq !== undefined
        ? this.refOriginals.get(`${ref.eventSeq}:${ref.provider ?? ''}:${ref.agentId ?? ''}`)
        : undefined;

      return {
        ...ref,
        ...(realAgentId ? { agentId: realAgentId } : {}),
        ...(realProjectId ? { projectId: realProjectId } : {}),
        ...(realEventId ? { eventId: realEventId } : {}),
        ...(modelMapping
          ? {
              provider: modelMapping.provider,
              model: modelMapping.canonicalModelId ?? modelMapping.model,
            }
          : {}),
        ...(origMeta?.effort !== undefined ? { effort: origMeta.effort } : {}),
        ...(origMeta?.contextWindow !== undefined ? { contextWindow: origMeta.contextWindow } : {}),
        ...(ref.excerpt ? { excerpt: this.unblindText(ref.excerpt) } : {}),
      };
    });
  }

  mapping(): BlindingAliasMapping[] {
    return [...this.aliasToMapping.values()].map((m) => ({ ...m }));
  }

  agentMapping(): BlindingAgentMapping[] {
    return [...this.aliasToAgentId.entries()].map(([alias, agentId]) => ({
      alias,
      agentId,
      ...(this.agentDisplayNames.has(agentId) ? { displayName: this.agentDisplayNames.get(agentId) } : {}),
    }));
  }
}

// ── Complete Denominators & Observational Calibration (Host-Stamped Only) ────

export function computeCrossScribeDenominators(
  scribes: readonly ScribeRecord[],
  rawRecords: readonly ScribeRawRecord[],
  episodes: readonly ScribeEpisode[],
  findings: readonly ScribeFinding[],
): CrossScribeDenominators {
  const byProject: Record<string, { turns: number; failures: number; errors: number; waiting: number }> = {};
  const byAgent: Record<string, { turns: number; failures: number; errors: number; waiting: number }> = {};

  const touch = (
    map: Record<string, { turns: number; failures: number; errors: number; waiting: number }>,
    key: string | null | undefined,
  ) => {
    if (!key) return null;
    if (!map[key]) map[key] = { turns: 0, failures: 0, errors: 0, waiting: 0 };
    return map[key];
  };

  let totalTurns = 0;
  let completedTurns = 0;
  let failedTurns = 0;
  let waitingEvents = 0;
  let errorEvents = 0;
  let helperSnapshots = 0;

  for (const raw of rawRecords) {
    if (raw.kind !== 'event') continue;
    const evt = raw.event;
    const pBucket = touch(byProject, evt.projectId);
    const aBucket = touch(byAgent, evt.agentId);
    if (evt.type === 'turn.ended') {
      totalTurns++;
      if (pBucket) pBucket.turns++;
      if (aBucket) aBucket.turns++;
      if (evt.outcome === 'failed' || evt.outcome === 'interrupted') {
        failedTurns++;
        if (pBucket) pBucket.failures++;
        if (aBucket) aBucket.failures++;
      } else {
        completedTurns++;
      }
    } else if (evt.type === 'agent.waiting') {
      waitingEvents++;
      if (pBucket) pBucket.waiting++;
      if (aBucket) aBucket.waiting++;
    } else if (evt.type === 'agent.error') {
      errorEvents++;
      if (pBucket) pBucket.errors++;
      if (aBucket) aBucket.errors++;
    } else if (evt.type === 'helper.snapshot') {
      helperSnapshots++;
    }
  }

  // Fallback to episode observedCounts when raw records have been rotated/pruned.
  if (rawRecords.length === 0 && episodes.length > 0) {
    for (const ep of episodes) {
      totalTurns += ep.observedCounts.turns ?? 0;
      failedTurns += ep.observedCounts.failures ?? 0;
      waitingEvents += ep.observedCounts.waiting ?? 0;
      errorEvents += ep.observedCounts.errors ?? 0;
      helperSnapshots += ep.observedCounts.snapshots ?? 0;
    }
    completedTurns = Math.max(0, totalTurns - failedTurns);
  }

  const stallEvents = findings.filter((f) => f.category === 'stall').reduce((sum, f) => sum + f.recurrenceCount, 0);
  const openFindings = findings.filter((f) => f.status === 'open').length;
  const confirmedFindings = findings.filter((f) => f.confidence === 'confirmed').length;
  const hypothesisFindings = findings.filter((f) => f.confidence === 'hypothesis').length;

  return {
    totalScribes: scribes.length,
    totalPasses: episodes.length,
    totalRawEvents: rawRecords.length,
    totalTurns,
    completedTurns,
    failedTurns,
    waitingEvents,
    errorEvents,
    stallEvents,
    helperSnapshots,
    totalFindings: findings.length,
    openFindings,
    confirmedFindings,
    hypothesisFindings,
    byProject,
    byAgent,
  };
}

interface MutableBucket {
  key: string;
  provider: string | null;
  model: string | null;
  canonicalModelId: string | null;
  effort: string | null;
  contextWindow: string | null;
  routingMode: string | null;
  sampleSize: number;
  totalTurns: number;
  completedTurns: number;
  failedTurns: number;
  waitingEvents: number;
  errorEvents: number;
  helperSnapshots: number;
  findingsByCategory: Partial<Record<ScribeFindingCategory, number>>;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  durationMs: number | null;
  evidenceRefs: ScribeEvidenceRef[];
}

function modelBucketKey(meta: {
  provider: string | null;
  model: string | null;
  canonicalModelId: string | null;
  effort: string | null;
  contextWindow: string | null;
  routingMode: string | null;
}): string {
  return [
    meta.provider ?? 'unknown',
    meta.canonicalModelId ?? meta.model ?? 'unknown',
    meta.effort ?? 'default',
    meta.contextWindow ?? 'default',
    meta.routingMode ?? 'unknown',
  ].join('|');
}

/**
 * Build host-stamped observational Auto calibration report across raw records,
 * episodes, and findings. Never reads self-reported model text from agent prose.
 */
export function buildObservationalCalibrationReport(
  scribes: readonly ScribeRecord[],
  rawRecords: readonly ScribeRawRecord[],
  episodes: readonly ScribeEpisode[],
  findings: readonly ScribeFinding[],
  nowMs = Date.now(),
): ObservationalCalibrationReport {
  const denominators = computeCrossScribeDenominators(scribes, rawRecords, episodes, findings);
  const buckets = new Map<string, MutableBucket>();

  const getOrCreate = (meta: {
    provider: string | null;
    model: string | null;
    canonicalModelId: string | null;
    effort: string | null;
    contextWindow: string | null;
    routingMode: string | null;
  }): MutableBucket => {
    const key = modelBucketKey(meta);
    let b = buckets.get(key);
    if (!b) {
      b = {
        key,
        ...meta,
        sampleSize: 0,
        totalTurns: 0,
        completedTurns: 0,
        failedTurns: 0,
        waitingEvents: 0,
        errorEvents: 0,
        helperSnapshots: 0,
        findingsByCategory: {},
        inputTokens: null,
        cachedInputTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        reasoningTokens: null,
        durationMs: null,
        evidenceRefs: [],
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (const raw of rawRecords) {
    if (raw.kind !== 'event') continue;
    const evt = raw.event;
    // Strictly use host-stamped metadata on raw records (never self-reported prose).
    const m = evt.metadata;
    if (!m || (!m.provider && !m.model && !m.canonicalModelId)) continue;
    const b = getOrCreate({
      provider: m.provider ?? null,
      model: m.model ?? null,
      canonicalModelId: m.canonicalModelId ?? null,
      effort: m.effort ?? null,
      contextWindow: m.contextWindow?.choice ?? null,
      routingMode: m.routingMode ?? null,
    });

    if (evt.type === 'turn.ended') {
      b.sampleSize++;
      b.totalTurns++;
      if (evt.outcome === 'failed' || evt.outcome === 'interrupted') {
        b.failedTurns++;
      } else {
        b.completedTurns++;
      }
      if (evt.usage) {
        b.inputTokens = addNullable(b.inputTokens, evt.usage.input);
        b.cachedInputTokens = addNullable(b.cachedInputTokens, evt.usage.cachedInput);
        b.cacheWriteTokens = addNullable(b.cacheWriteTokens, evt.usage.cacheWrite);
        b.outputTokens = addNullable(b.outputTokens, evt.usage.output);
        b.reasoningTokens = addNullable(b.reasoningTokens, evt.usage.reasoning);
        b.durationMs = addNullable(b.durationMs, evt.usage.durationMs);
      }
      if (b.evidenceRefs.length < 8) {
        b.evidenceRefs.push({
          eventSeq: evt.seq,
          ts: evt.ts,
          ...(evt.agentId ? { agentId: evt.agentId } : {}),
          ...(evt.projectId ? { projectId: evt.projectId } : {}),
          machineId: evt.machineId,
          provider: b.provider,
          model: b.canonicalModelId ?? b.model,
          effort: b.effort,
          contextWindow: b.contextWindow,
        });
      }
    } else if (evt.type === 'agent.waiting') {
      b.waitingEvents++;
    } else if (evt.type === 'agent.error') {
      b.errorEvents++;
      if (b.evidenceRefs.length < 8) {
        b.evidenceRefs.push({
          eventSeq: evt.seq,
          ts: evt.ts,
          ...(evt.agentId ? { agentId: evt.agentId } : {}),
          machineId: evt.machineId,
          provider: b.provider,
          model: b.canonicalModelId ?? b.model,
          effort: b.effort,
          contextWindow: b.contextWindow,
        });
      }
    } else if (evt.type === 'helper.snapshot') {
      b.helperSnapshots++;
    }
  }

  for (const finding of findings) {
    for (const ref of finding.evidenceRefs) {
      if (!ref.provider && !ref.model) continue;
      const b = getOrCreate({
        provider: ref.provider ?? null,
        model: ref.model ?? null,
        canonicalModelId: null,
        effort: ref.effort ?? null,
        contextWindow: ref.contextWindow ?? null,
        routingMode: null,
      });
      b.findingsByCategory[finding.category] = (b.findingsByCategory[finding.category] ?? 0) + finding.recurrenceCount;
      if (b.sampleSize === 0) b.sampleSize = finding.sampleSize;
      if (b.evidenceRefs.length < 8) b.evidenceRefs.push({ ...ref });
    }
  }

  const finalBuckets: ObservationalModelBucket[] = [];
  const observations: CalibrationObservation[] = [];

  for (const b of buckets.values()) {
    const failureRate = b.totalTurns > 0 ? Number((b.failedTurns / b.totalTurns).toFixed(3)) : null;
    const spend = formatSynthesisSpend({
      inputTokens: b.inputTokens,
      cachedInputTokens: b.cachedInputTokens,
      cacheWriteTokens: b.cacheWriteTokens,
      outputTokens: b.outputTokens,
      reasoningTokens: b.reasoningTokens,
      turns: b.totalTurns,
      durationMs: b.durationMs,
    });
    finalBuckets.push({
      key: b.key,
      provider: b.provider,
      model: b.model,
      canonicalModelId: b.canonicalModelId,
      effort: b.effort,
      contextWindow: b.contextWindow,
      routingMode: b.routingMode,
      sampleSize: b.sampleSize,
      totalTurns: b.totalTurns,
      completedTurns: b.completedTurns,
      failedTurns: b.failedTurns,
      failureRate,
      waitingEvents: b.waitingEvents,
      errorEvents: b.errorEvents,
      helperSnapshots: b.helperSnapshots,
      findingsByCategory: b.findingsByCategory,
      spend,
    });

    const stallOrDefectCount = (b.findingsByCategory.stall ?? 0) + (b.findingsByCategory.defect ?? 0);
    if (b.totalTurns >= MIN_RECURRING_PROPOSAL_SAMPLES && failureRate !== null && failureRate >= 0.4) {
      observations.push({
        id: `cal-fail-${b.key}`,
        bucketKey: b.key,
        provider: b.provider,
        model: b.model,
        canonicalModelId: b.canonicalModelId,
        effort: b.effort,
        confidence: b.totalTurns >= 4 ? 'confirmed' : 'hypothesis',
        sampleSize: b.totalTurns,
        summary: `Observed ${b.failedTurns}/${b.totalTurns} failed turns (${Math.round(failureRate * 100)}%) for ${b.provider ?? 'unknown'}/${b.canonicalModelId ?? b.model ?? 'unknown'} (effort: ${b.effort ?? 'default'}). Review Auto preset sizing before changing defaults.`,
        evidenceRefs: b.evidenceRefs,
        applyMode: 'proposal_only',
        requiresUserApproval: true,
        autoApplied: false,
        complementsAutoBurnForecast: true,
      });
    } else if (stallOrDefectCount >= MIN_RECURRING_PROPOSAL_SAMPLES) {
      observations.push({
        id: `cal-recurring-${b.key}`,
        bucketKey: b.key,
        provider: b.provider,
        model: b.model,
        canonicalModelId: b.canonicalModelId,
        effort: b.effort,
        confidence: 'hypothesis',
        sampleSize: Math.max(b.sampleSize, stallOrDefectCount),
        summary: `Observed ${stallOrDefectCount} stall/defect recurrences on ${b.provider ?? 'unknown'}/${b.canonicalModelId ?? b.model ?? 'unknown'} (effort: ${b.effort ?? 'default'}). Consider reviewing Auto difficulty mapping.`,
        evidenceRefs: b.evidenceRefs,
        applyMode: 'proposal_only',
        requiresUserApproval: true,
        autoApplied: false,
        complementsAutoBurnForecast: true,
      });
    }
  }

  finalBuckets.sort((a, b) => b.totalTurns - a.totalTurns || b.sampleSize - a.sampleSize || a.key.localeCompare(b.key));
  return {
    generatedAt: nowMs,
    denominators,
    buckets: finalBuckets,
    observations,
    complementsAutoBurnForecast: true,
    autoApplied: false,
    memoryMutated: false,
  };
}

// ── 2+ Recurrence Skill / Instruction / Preset Proposal Extraction ───────────

/**
 * Extracts proposal-only improvement candidates across scribes that meet the
 * 2+ same-cause recurrence rule. Proposals NEVER auto-apply.
 */
export function extractRecurringProposalCandidates(
  findings: readonly ScribeFinding[],
  minRecurrence = MIN_RECURRING_PROPOSAL_SAMPLES,
): RecurringProposalCandidate[] {
  const groups = new Map<string, {
    target: ScribeProposedChange['target'];
    category: ScribeFindingCategory;
    confirmedCount: number;
    sampleSize: number;
    recurrenceCount: number;
    summary: string;
    rationale?: string;
    findingIds: string[];
    evidenceRefs: ScribeEvidenceRef[];
  }>();

  for (const f of findings) {
    if (f.status === 'dismissed') continue;
    const target: ScribeProposedChange['target'] = f.proposedChange?.target
      ?? (f.category === 'calibration' ? 'preset' : f.category === 'playbook_candidate' ? 'skill' : 'instruction');
    const summary = f.proposedChange?.summary ?? f.title;
    const key = f.signatureKey
      ? `sig:${f.signatureKey}`
      : `${f.category}:${target}:${summary.trim().toLowerCase().slice(0, 80)}`;

    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        target,
        category: f.category,
        confirmedCount: f.confidence === 'confirmed' ? 1 : 0,
        sampleSize: f.sampleSize,
        recurrenceCount: f.recurrenceCount,
        summary,
        rationale: f.proposedChange?.rationale,
        findingIds: [f.id],
        evidenceRefs: f.evidenceRefs.slice(0, 8),
      });
    } else {
      existing.confirmedCount += f.confidence === 'confirmed' ? 1 : 0;
      existing.sampleSize += f.sampleSize;
      existing.recurrenceCount += f.recurrenceCount;
      existing.findingIds.push(f.id);
      for (const ref of f.evidenceRefs) {
        if (existing.evidenceRefs.length >= 12) break;
        existing.evidenceRefs.push(ref);
      }
    }
  }

  const out: RecurringProposalCandidate[] = [];
  for (const [key, g] of groups.entries()) {
    const effectiveCount = Math.max(g.recurrenceCount, g.sampleSize, g.findingIds.length);
    if (effectiveCount < minRecurrence) continue;
    out.push({
      key,
      target: g.target,
      category: g.category,
      confidence: g.confirmedCount > 0 ? 'confirmed' : 'hypothesis',
      sampleSize: Math.max(g.sampleSize, effectiveCount),
      recurrenceCount: g.recurrenceCount,
      summary: scrubScribeText(g.summary, { maxChars: 400, mode: 'prose' }).text,
      ...(g.rationale ? { rationale: scrubScribeText(g.rationale, { maxChars: 600, mode: 'prose' }).text } : {}),
      findingIds: g.findingIds,
      evidenceRefs: g.evidenceRefs,
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
    });
  }

  out.sort((a, b) => b.recurrenceCount - a.recurrenceCount || b.sampleSize - a.sampleSize);
  return out;
}

/**
 * Validates skill/instruction/preset proposals:
 * - Enforces 2+ recurrence rule (`sampleSize >= 2` and at least 1 evidenceRef).
 * - Unblinds text & evidence refs on the host when a blinding session was used.
 * - Marks every accepted proposal strictly `proposal_only` (`autoApplied: false`).
 */
export function validateSynthesisProposals(
  rawProposals: readonly RawSynthesisProposalInput[] | undefined,
  blinding: ScribeBlindingSession | null,
): { accepted: SynthesisProposalItem[]; rejectedReasons: string[] } {
  if (!Array.isArray(rawProposals) || rawProposals.length === 0) {
    return { accepted: [], rejectedReasons: [] };
  }
  const accepted: SynthesisProposalItem[] = [];
  const rejectedReasons: string[] = [];

  for (const item of rawProposals.slice(0, 20)) {
    const summaryRaw = typeof item.summary === 'string' ? item.summary.trim() : '';
    if (!summaryRaw) {
      rejectedReasons.push('Dropped proposal with empty summary.');
      continue;
    }
    const sampleSize = typeof item.sampleSize === 'number' && Number.isFinite(item.sampleSize)
      ? Math.floor(item.sampleSize)
      : 0;
    if (sampleSize < MIN_RECURRING_PROPOSAL_SAMPLES) {
      rejectedReasons.push(
        `Dropped proposal "${summaryRaw.slice(0, 60)}": requires sampleSize >= ${MIN_RECURRING_PROPOSAL_SAMPLES} (got ${sampleSize}).`,
      );
      continue;
    }
    const refs: readonly ScribeEvidenceRef[] = Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [];
    if (refs.length === 0) {
      rejectedReasons.push(`Dropped proposal "${summaryRaw.slice(0, 60)}": requires at least one evidenceRef.`);
      continue;
    }

    const unblindedSummary = blinding ? blinding.unblindText(summaryRaw) : summaryRaw;
    const unblindedRationale = item.rationale
      ? (blinding ? blinding.unblindText(item.rationale) : item.rationale)
      : undefined;
    const unblindedRefs = blinding ? blinding.unblindEvidenceRefs(refs) : refs.map((r) => ({ ...r }));

    accepted.push({
      target: item.target,
      summary: scrubScribeText(unblindedSummary, { maxChars: 400, mode: 'prose' }).text,
      ...(unblindedRationale
        ? { rationale: scrubScribeText(unblindedRationale, { maxChars: 600, mode: 'prose' }).text }
        : {}),
      confidence: item.confidence === 'confirmed' ? 'confirmed' : 'hypothesis',
      sampleSize,
      evidenceRefs: unblindedRefs,
      applyMode: 'proposal_only',
      requiresUserApproval: true,
      autoApplied: false,
    });
  }

  return { accepted, rejectedReasons };
}

// ── Zero-Token Cross-Scribe Calibration Reader ───────────────────────────────

export async function loadCrossScribeData(
  store: ScribeStore,
  filters: ScribeSynthesisFilters = {},
): Promise<{
  scribes: ScribeRecord[];
  rawRecords: ScribeRawRecord[];
  episodes: ScribeEpisode[];
  findings: ScribeFinding[];
}> {
  const allScribes = await store.listScribes();
  const scribeIdFilter = filters.scribeIds && filters.scribeIds.length > 0
    ? new Set(filters.scribeIds.map((id) => validateScribeId(id, 'scribeId')))
    : null;
  const scribes = scribeIdFilter
    ? allScribes.filter((s) => scribeIdFilter.has(s.id))
    : allScribes;

  const common = {
    ...(filters.projectId ? { projectId: filters.projectId } : {}),
    ...(filters.targetAgentId ? { targetAgentId: filters.targetAgentId } : {}),
    ...(filters.machineId ? { machineId: filters.machineId } : {}),
    ...(filters.fromTs !== undefined ? { fromTs: filters.fromTs } : {}),
    ...(filters.toTs !== undefined ? { toTs: filters.toTs } : {}),
  };

  const rawRecords: ScribeRawRecord[] = [];
  const episodes: ScribeEpisode[] = [];
  const findings: ScribeFinding[] = [];

  if (scribeIdFilter && scribeIdFilter.size > 0) {
    for (const scribeId of scribeIdFilter) {
      if (rawRecords.length < MAX_SYNTHESIS_RAW_RECORDS) {
        const r = await store.readRaw({
          ...common,
          scribeId,
          limit: Math.min(100, MAX_SYNTHESIS_RAW_RECORDS - rawRecords.length),
        });
        rawRecords.push(...r.items);
      }
      if (episodes.length < MAX_SYNTHESIS_EPISODES) {
        const e = await store.readEpisodes({
          ...common,
          scribeId,
          limit: Math.min(100, MAX_SYNTHESIS_EPISODES - episodes.length),
        });
        episodes.push(...e.items);
      }
      if (findings.length < MAX_SYNTHESIS_FINDINGS) {
        const f = await store.listFindings({
          ...common,
          scribeId,
          limit: Math.min(100, MAX_SYNTHESIS_FINDINGS - findings.length),
        });
        findings.push(...f.items);
      }
    }
  } else {
    const r = await store.readRaw({ ...common, limit: 100 });
    rawRecords.push(...r.items);
    const e = await store.readEpisodes({ ...common, limit: 100 });
    episodes.push(...e.items);
    const f = await store.listFindings({ ...common, limit: 100 });
    findings.push(...f.items);
  }

  return { scribes, rawRecords, episodes, findings };
}

/**
 * Deterministic, zero-token cross-scribe calibration and proposal summary.
 * Safe to call anytime; never launches helpers, spends tokens, or mutates memory/presets.
 */
export async function getScribeCalibrationSummary(
  filters: ScribeSynthesisFilters = {},
  options: { store?: ScribeStore; helperEvalsStore?: HelperEvalsStore; now?: () => number } = {},
): Promise<ScribeCalibrationSummaryResult> {
  const store = options.store ?? getScribeStore();
  const now = options.now ?? (() => Date.now());
  const { scribes, rawRecords, episodes, findings } = await loadCrossScribeData(store, filters);
  const calibration = buildObservationalCalibrationReport(scribes, rawRecords, episodes, findings, now());
  const recurringProposals = extractRecurringProposalCandidates(findings);
  let helperEvals: HelperEvalRollupSummary | undefined;
  if (filters.includeHelperEvals === true) {
    helperEvals = await getHelperEvalRollup(
      {
        ...(filters.projectId ? { projectId: filters.projectId } : {}),
        ...(filters.taskProfile ? { taskProfile: filters.taskProfile } : {}),
        ...(filters.fromTs !== undefined ? { fromTs: filters.fromTs } : {}),
        ...(filters.toTs !== undefined ? { toTs: filters.toTs } : {}),
      },
      { ...(options.helperEvalsStore ? { store: options.helperEvalsStore } : {}), now },
    );
  }
  return {
    denominators: calibration.denominators,
    calibration,
    recurringProposals,
    ...(helperEvals ? { helperEvals } : {}),
    applyMode: 'proposal_only',
    autoApplied: false,
    memoryMutated: false,
  };
}
