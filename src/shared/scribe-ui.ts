/**
 * Shared Scribe UI contracts and pure formatters (#4756, part of #4748).
 *
 * Bridges `src/main/services/scribe/*` with `src/preload/scribe.ts` and
 * renderer Scribe views without importing main-process modules into renderer.
 *
 * Usage attribution invariant (`docs/usage-attribution.md`):
 * Absent provider figures remain `null` in DTOs and render as `"unknown"`,
 * never `"0"`. Explicitly reported `0` renders as `"0"`.
 */

export const SCRIBE_BYTES_PER_MB = 1024 * 1024;
export const DEFAULT_SCRIBE_RAW_MAX_MB = 50;
export const DEFAULT_SCRIBE_EPISODES_MAX_MB = 20;
export const MIN_SCRIBE_CAP_MB = 1;
export const MAX_SCRIBE_RAW_CAP_MB = 10 * 1024; // 10 GB
export const MAX_SCRIBE_EPISODES_CAP_MB = 5 * 1024; // 5 GB

export type ScribeTarget =
  | { kind: 'all_readable'; machineId?: string }
  | { kind: 'agent'; agentId: string; machineId?: string }
  | { kind: 'project'; projectId: string; machineId?: string }
  | { kind: 'machine'; machineId: string };

export type ScribeWakeMode = 'coalesce' | 'interval';

export interface ScribeWakePolicy {
  mode: ScribeWakeMode;
  coalesceSeconds?: number;
  maxQuietMinutes?: number;
  throttle?: { maxRuns: number; perMinutes: number };
}

export type ScribeInactivityAlertKind = 'no_progress' | 'waiting_input' | 'queue_unpicked';

export interface ScribeInactivityAlert {
  id: string;
  kind: ScribeInactivityAlertKind;
  thresholdMinutes: number;
  targets?: ScribeTarget[];
  notifyOnHostOffline?: boolean;
}

export type ScribeStatus = 'active' | 'paused' | 'stopped' | 'expired';
export type ScribeUiStatus = 'running' | 'idle' | 'expired' | 'stopped';
export type ScribeSandboxMode = 'read-only' | 'full_access' | 'inherited';

export type ScribeFindingStatus = 'open' | 'closed' | 'dismissed';
export type ScribeFindingSeverity = 'info' | 'warning' | 'attention';
export type ScribeFindingCategory =
  | 'stall'
  | 'drift'
  | 'friction'
  | 'defect'
  | 'playbook_candidate'
  | 'calibration'
  | 'retro';
export type ScribeFindingConfidence = 'confirmed' | 'hypothesis';
export type ScribeProposedChangeTarget = 'skill' | 'instruction' | 'preset' | 'workflow' | 'other';

/** Direct spend accounting from `scribes.json`. Absent provider figures are `null`, never `0`. */
export interface ScribeSpendSummary {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  turns: number;
}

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

export interface ScribeFindingView {
  id: string;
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

export interface ScribeExampleBriefView {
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

export interface CreateScribeBriefInput {
  title: string;
  brief: string;
  goals?: string[];
  defaultDurationMinutes?: number;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
}

export interface UpdateScribeBriefPatch {
  title?: string;
  brief?: string;
  goals?: string[];
  defaultDurationMinutes?: number;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
}

export interface ScribeDefaultInactivitySettings {
  enabled: boolean;
  kind: ScribeInactivityAlertKind;
  thresholdMinutes: number;
  notifyOnHostOffline: boolean;
}

export const DEFAULT_SCRIBE_INACTIVITY_SETTINGS: ScribeDefaultInactivitySettings = {
  enabled: false,
  kind: 'no_progress',
  thresholdMinutes: 30,
  notifyOnHostOffline: true,
};

export interface ScribeSettingsView {
  enabled: boolean;
  rawMaxBytes: number;
  episodesMaxBytes: number;
  perScribeSoftRawBytes?: number;
  defaultInactivityAlert: ScribeDefaultInactivitySettings;
}

export interface ScribeSettingsPatch {
  enabled?: boolean;
  rawMaxBytes?: number;
  episodesMaxBytes?: number;
  defaultInactivityAlert?: Partial<ScribeDefaultInactivitySettings>;
}

export interface ScribeStorageStatsView {
  rawBytes: number;
  rawMaxBytes: number;
  rawSegmentCount: number;
  episodesBytes: number;
  episodesMaxBytes: number;
  episodesSegmentCount: number;
  findingsBytes: number;
  findingsCount: number;
  openFindingsCount: number;
  activeScribesCount: number;
}

export interface ScribePruneStorageInput {
  tier: 'raw' | 'episodes' | 'both';
}

export interface ScribePruneStorageResult {
  deletedRawCount: number;
  deletedEpisodesCount: number;
  remainingRawBytes: number;
  remainingEpisodesBytes: number;
}

export interface ScribeClearStorageInput {
  raw?: boolean;
  episodes?: boolean;
  /**
   * Must be explicitly `true` to delete open findings across **all scribes**;
   * defaults to `false`. Refused by main unless `raw` or `episodes` is also true.
   */
  confirmDeleteOpenFindings?: boolean;
}

export interface ScribeClearStorageResult {
  deletedRawSegments: number;
  deletedEpisodeSegments: number;
  deletedOpenFindings: number;
}

export interface ScribeEpisodeHeadline {
  id: string;
  pass: number;
  ts: number;
  summary: string;
}

export interface ScribeInactivityWaitView {
  ruleId: string;
  kind: ScribeInactivityAlertKind;
  agentId: string;
  machineId: string;
  remote: boolean;
  startedAt: number;
  dueAt: number;
  pausedAt?: number;
  remainingMs?: number;
  lastEventTs?: number;
  lastEventType?: string;
}

export interface ScribeOfflineMachineView {
  machineId: string;
  deviceName: string;
  since: number;
}

export interface ScribeInactivityStatus {
  rules: ScribeInactivityAlert[];
  activeWaits: ScribeInactivityWaitView[];
  lastActivityAt: number | null;
  /** Distinct `host_offline` entries when a watched remote host is disconnected. */
  hostOffline: ScribeOfflineMachineView[];
}

export interface ScribeCardItem {
  id: string;
  title: string;
  status: ScribeStatus;
  uiStatus: ScribeUiStatus;
  brief: string;
  goals: string[];
  targets: ScribeTarget[];
  targetLabels: string[];
  expiresAt?: string;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts: ScribeInactivityAlert[];
  inactivityStatus: ScribeInactivityStatus;
  lastPass: number;
  lastPassAt?: number;
  latestEpisode: ScribeEpisodeHeadline | null;
  spend: ScribeSpendSummary;
  findings: ScribeFindingView[];
  openFindingsCount: number;
  createdAt: number;
  updatedAt: number;
  createdBy?: 'user' | 'dispatcher';
  provider?: string;
  model?: string;
  effort?: string | null;
  sandboxMode?: ScribeSandboxMode;
}

export interface ScribeTargetAgentOption {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
}

export interface ScribeTargetProjectOption {
  id: string;
  name: string;
}

export interface ScribeTargetMachineOption {
  machineId: string;
  name: string;
  online: boolean;
}

export interface ScribeTargetOptions {
  agents: ScribeTargetAgentOption[];
  projects: ScribeTargetProjectOption[];
  machines: ScribeTargetMachineOption[];
}

export interface ScribeOverview {
  settings: ScribeSettingsView;
  storage: ScribeStorageStatsView;
  scribes: ScribeCardItem[];
  exampleBriefs: ScribeExampleBriefView[];
  exampleBriefsError?: string | null;
  targetOptions: ScribeTargetOptions;
  activeScribesCount: number;
  openFindingsCount: number;
}

export interface StartScribeUiInput {
  title?: string;
  brief: string;
  goals?: string[];
  targets: ScribeTarget[];
  expiresAt: string;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
}

export interface UpdateScribeUiPatch {
  title?: string;
  brief?: string;
  goals?: string[];
  expiresAt?: string;
  wakePolicy?: ScribeWakePolicy;
  inactivityAlerts?: ScribeInactivityAlert[];
}

export interface ExtendScribeUiInput {
  expiresAt?: string;
  addMinutes?: number;
}

export interface UpdateFindingUiInput {
  status?: ScribeFindingStatus;
  correction?: string;
}

// ── Pure Display Formatters ──────────────────────────────────────────────────

/** Format byte sizes cleanly for storage usage and caps. */
export function formatScribeBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(2)} GB`;
}

/**
 * Format a single provider token figure honoring `docs/usage-attribution.md`:
 * absent figures (`null` / `undefined` / non-finite) always render as `"unknown"`,
 * never `"0"`. Reported `0` stays `"0"`.
 */
export function formatScribeTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || typeof value !== 'number' || !Number.isFinite(value)) {
    return 'unknown';
  }
  const n = Math.max(0, Math.trunc(value));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString('en-US');
}

export interface FormattedScribeSpend {
  input: string;
  cachedInput: string;
  cacheWrite: string;
  output: string;
  reasoning: string;
  turns: string;
  summary: string;
}

/**
 * Format a scribe's direct spend summary from `scribes.json`.
 * Absent provider figures stay `"unknown"`, never `"0"`.
 */
export function formatScribeSpend(
  spend: (Omit<ScribeSpendSummary, 'turns'> & { turns?: number | null }) | null | undefined,
): FormattedScribeSpend {
  if (!spend) {
    return {
      input: 'unknown',
      cachedInput: 'unknown',
      cacheWrite: 'unknown',
      output: 'unknown',
      reasoning: 'unknown',
      turns: 'unknown',
      summary: 'unknown',
    };
  }
  const input = formatScribeTokenCount(spend.inputTokens);
  const cachedInput = formatScribeTokenCount(spend.cachedInputTokens);
  const cacheWrite = formatScribeTokenCount(spend.cacheWriteTokens);
  const output = formatScribeTokenCount(spend.outputTokens);
  const reasoning = formatScribeTokenCount(spend.reasoningTokens);
  const hasTurns = typeof spend.turns === 'number' && Number.isFinite(spend.turns) && spend.turns >= 0;
  const turns = !hasTurns
    ? 'unknown'
    : Math.trunc(spend.turns as number) === 1
      ? '1 turn'
      : `${Math.trunc(spend.turns as number)} turns`;
  const hasAnyToken = spend.inputTokens !== null || spend.outputTokens !== null;
  const summary = hasAnyToken
    ? `${turns} · ${input} in, ${output} out`
    : `${turns} · tokens unknown`;
  return { input, cachedInput, cacheWrite, output, reasoning, turns, summary };
}

/** Format minutes into a compact human duration such as `30m`, `4h`, or `2d 4h`. */
export function formatScribeDurationMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0m';
  const rounded = Math.round(minutes);
  if (rounded < 60) return `${rounded}m`;
  const hours = Math.floor(rounded / 60);
  const remMinutes = rounded % 60;
  if (hours < 24) return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Format a scribe's expiry countdown and local timestamp. */
export function formatScribeExpiry(
  expiresAt: string | undefined,
  nowMs: number,
  uiStatus: ScribeUiStatus,
): { countdown: string; timestamp: string | null } {
  if (!expiresAt) return { countdown: 'No expiry set', timestamp: null };
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return { countdown: 'Unknown expiry', timestamp: null };
  const timestamp = new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  if (uiStatus === 'stopped') return { countdown: 'Stopped', timestamp };
  if (uiStatus === 'expired' || ms <= nowMs) return { countdown: 'Expired', timestamp };
  const remainingMinutes = Math.max(1, Math.ceil((ms - nowMs) / 60_000));
  return { countdown: `${formatScribeDurationMinutes(remainingMinutes)} left`, timestamp };
}

export function formatInactivityKindLabel(kind: ScribeInactivityAlertKind): string {
  if (kind === 'waiting_input') return 'Waiting for input';
  if (kind === 'queue_unpicked') return 'Queued message unpicked';
  return 'No progress';
}

export function formatScribeStatusLabel(status: ScribeUiStatus): string {
  if (status === 'running') return 'Running';
  if (status === 'idle') return 'Idle';
  if (status === 'expired') return 'Expired';
  return 'Stopped';
}

export function formatFindingConfidenceLabel(confidence: ScribeFindingConfidence): string {
  return confidence === 'confirmed' ? 'Confirmed' : 'Hypothesis';
}

export function formatEvidenceSummary(refs: readonly ScribeEvidenceRef[]): string {
  if (!refs || refs.length === 0) return 'No linked evidence';
  const countLabel = refs.length === 1 ? '1 evidence ref' : `${refs.length} evidence refs`;
  const first = refs[0];
  const parts: string[] = [];
  if (first.agentId) parts.push(first.agentId);
  if (first.machineId && first.machineId !== 'local') parts.push(`on ${first.machineId}`);
  if (first.model) parts.push(first.model);
  else if (first.provider) parts.push(first.provider);
  if (first.excerpt) {
    const trimmed = first.excerpt.trim().slice(0, 90);
    if (trimmed) parts.push(trimmed);
  }
  return parts.length > 0 ? `${countLabel} · ${parts.join(' · ')}` : countLabel;
}
