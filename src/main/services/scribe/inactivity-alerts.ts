/**
 * Deterministic host-owned Scribe inactivity alerts (#4753, part of #4748).
 *
 * Evaluates inactivity timers directly in the Clubhouse main process against
 * the host event stream (`ScribeEventCollector`) — never inside a scribe LLM
 * turn — so alerts fire reliably even when an owning scribe helper is asleep,
 * paused, rate-limited, or failed.
 *
 * Guarantees:
 * - Zero overhead when no inactivity rules are registered: zero collector
 *   registrations, zero bus listeners, and zero timers.
 * - Three deterministic alert kinds (`no_progress`, `waiting_input`,
 *   `queue_unpicked`) plus distinct `host_offline` notices when a remote host
 *   emits `device.offline` and `notifyOnHostOffline` is enabled.
 * - Persisted waits modeled on `PersistedWait` in `actions/engine.ts` so
 *   active countdowns survive app restarts.
 * - Offline & OS-sleep false-alarm protection:
 *   - Remote `device.offline` pauses remote waits (preserving remaining time)
 *     instead of misreporting a disconnected host as a hung agent;
 *     `device.online` resumes cleanly.
 *   - Local OS sleep/wake (`app.returned`, `powerMonitor` resume, or
 *     wall-clock jump) reconciles persisted waits against live awake targets,
 *     dropping sleeping local targets and excluding OS sleep time for
 *     still-awake local targets.
 * - Dispatcher-first delivery: routes every alert exclusively to the
 *   Dispatcher controller first, never directly messaging watched agents.
 * - Reuses `pending-interaction-summary` scrubbers (no new secret regexes),
 *   bounds every string/array, requires no new grants, and spends zero tokens.
 */

import * as path from 'path';
import type { ChatEvent } from '../../../shared/chat';
import { agentRegistry } from '../agent-registry';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import {
  scrubInteractionText,
  scrubStructuredDetail,
  type PendingPermissionSummary,
  type PendingQuestionSummary,
} from '../agent-runtime/pending-interaction-summary';
import { canReachMachine, getSatellite, getSatellites } from '../annex-client';
import { getIdentity } from '../annex-identity';
import { onAppEvent, type AppEvent } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import {
  deliverToDispatcher,
  dispatcherInboxId,
  type DispatcherDeliveryRequest,
} from '../clubhouse-mcp/tools/dispatcher-delivery';
import { dispatcherDisplayName, getDispatcherAgentId } from '../dispatcher/dispatcher-service';
import { isDispatcherEnabled } from '../dispatcher/dispatcher-settings';
import { clearDispatcherBackgroundWork, noteDispatcherBackgroundWork } from '../dispatcher/dispatcher-usage';
import { appLog } from '../log-service';
import * as projectStore from '../project-store';
import { backupUnreadableSettings, createSettingsStore } from '../settings-store';
import {
  getScribeEventCollector,
  type ScribeCollectedEvent,
  type ScribeEventCollector,
  type ScribeTarget,
} from './event-collector';

const NS = 'core:scribe';

// ── Bounds & Timing Constants ────────────────────────────────────────────────

export const MAX_INACTIVITY_RULES = 100;
export const MAX_INACTIVITY_WAITS = 500;
export const MAX_TARGETS_PER_RULE = 64;
export const MAX_OFFLINE_MACHINES = 128;
export const MIN_THRESHOLD_MINUTES = 1 / 60;
export const MAX_THRESHOLD_MINUTES = 7 * 24 * 60;
export const MAX_ID_CHARS = 200;
export const MAX_LABEL_CHARS = 200;
export const MAX_NAME_CHARS = 120;
export const MAX_DETAIL_CHARS = 400;
export const MAX_ALERT_SUMMARY_CHARS = 2000;
export const MAX_TIMER_STEP_MS = 60_000;
export const CLOCK_JUMP_TOLERANCE_MS = 60_000;
export const DEFAULT_RECONNECT_GRACE_MS = 90_000;

const MAX_TIMER_MS = 2_147_483_647;
const PRE_SCRUB_SLACK = 256;
const TRUNCATED_SUFFIX = '…[truncated]';
const COLLECTOR_REG_PREFIX = 'inactivity-rule:';
const STORE_FILE = 'scribe-inactivity-waits.json';

// ── Public Contract Types ────────────────────────────────────────────────────

export type ScribeInactivityAlertKind = 'no_progress' | 'waiting_input' | 'queue_unpicked';
export type ScribeDeliveredAlertKind = ScribeInactivityAlertKind | 'host_offline';

/** Rule shape matching docs/scribe.md §5.1. */
export interface ScribeInactivityAlert {
  id: string;
  kind: ScribeInactivityAlertKind;
  thresholdMinutes: number;
  targets?: ScribeTarget[];
  notifyOnHostOffline?: boolean;
}

/** Resolved, registered inactivity rule evaluated by the host engine. */
export interface ScribeInactivityRule {
  id: string;
  /** Optional owning scribe id (informational only; host fires even if scribe is down). */
  scribeId?: string;
  kind: ScribeInactivityAlertKind;
  thresholdMinutes: number;
  targets: ScribeTarget[];
  notifyOnHostOffline: boolean;
  label?: string;
}

export interface ScribeLastEventSummary {
  type: string;
  ts: number;
  detail?: string;
}

/**
 * Persisted countdown modeled on `PersistedWait` in `src/main/services/actions/engine.ts`.
 * Survives app restarts and tracks remote host offline pause + OS-sleep exclusion.
 */
export interface PersistedInactivityWait {
  key: string;
  ruleId: string;
  scribeId?: string;
  kind: ScribeInactivityAlertKind;
  machineId: string;
  remote: boolean;
  agentId: string;
  projectId?: string;
  messageId?: string;
  transport?: 'local_chat' | 'annex';
  startedAt: number;
  dueAt: number;
  pausedAt?: number;
  remainingMs?: number;
  excludedSleepMs?: number;
  lastEvent?: ScribeLastEventSummary;
  waitingReason?: 'question' | 'permission';
  pendingQuestion?: PendingQuestionSummary | null;
  pendingPermission?: PendingPermissionSummary | null;
}

export interface OfflineMachineRecord {
  since: number;
  deviceName: string;
  notifiedRuleIds: string[];
}

export interface InactivityEngineState {
  version: 1;
  rules: ScribeInactivityRule[];
  waits: PersistedInactivityWait[];
  offlineMachines: Record<string, OfflineMachineRecord>;
  lastClockAt?: number;
}

export interface InactivityWaitStorage {
  load(): InactivityEngineState;
  save(state: InactivityEngineState): void;
  flush?(): Promise<void>;
}

export interface InactivityEngineClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AwakeTargetInfo {
  agentId: string;
  machineId: string;
  remote: boolean;
  projectId: string | null;
  name: string | null;
}

export interface ScribeInactivityAlertPayload {
  version: 1;
  alertId: string;
  alertKind: ScribeDeliveredAlertKind;
  ruleId: string;
  scribeId: string | null;
  target: {
    agentId: string | null;
    agentName: string | null;
    projectId: string | null;
    machineId: string;
    remote: boolean;
    deviceName: string | null;
  };
  thresholdMinutes: number;
  startedAt: number;
  firedAt: number;
  elapsedQuietMs: number;
  lastObservedEvent: ScribeLastEventSummary | null;
  waitingReason: 'question' | 'permission' | null;
  pendingQuestion: PendingQuestionSummary | null;
  pendingPermission: PendingPermissionSummary | null;
  messageId: string | null;
  transport: 'local_chat' | 'annex' | null;
  summary: string;
}

export interface InactivityAlertDeliveryInput {
  alert: ScribeInactivityAlertPayload;
  text: string;
}

export interface ScribeInactivityEngineDeps {
  clock: InactivityEngineClock;
  storage: InactivityWaitStorage;
  collector: Pick<ScribeEventCollector, 'registerTargets' | 'unregisterTargets' | 'onCollectedEvent'>;
  localMachineId: () => string;
  onAppEvent: (listener: (event: AppEvent) => void) => () => void;
  onChatEvent: (listener: (event: ChatEvent) => void) => () => void;
  listAwakeTargets: () => AwakeTargetInfo[];
  isLocalAgentRunning: (agentId: string) => boolean;
  isRemoteAgentRunning: (machineId: string, agentId: string) => boolean | undefined;
  isRemoteHostOnline: (machineId: string) => boolean | undefined;
  hasLocalPendingInteraction: (agentId: string, reason: 'question' | 'permission') => boolean | undefined;
  isLocalMessageStillQueued: (agentId: string, messageId: string) => boolean | undefined;
  agentName: (agentId: string, machineId?: string) => string | null;
  deliverToDispatcherController: (input: InactivityAlertDeliveryInput) => Promise<{ delivered: boolean; woke?: boolean }>;
  reconnectGraceMs?: number;
}

export type ScribeInactivityWakeReason = 'app_returned' | 'power_resume' | 'clock_jump';

// ── Scrubbing & Bounding Helpers ─────────────────────────────────────────────

function boundPlainString(input: string, maxChars: number): string {
  const cleaned = input.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars);
}

function scrubAndBound(
  input: string,
  maxChars: number,
  scrubber: (value: string) => string = scrubInteractionText,
): string {
  if (!input) return '';
  const preLimit = Math.max(maxChars * 2, maxChars + PRE_SCRUB_SLACK);
  const preTruncated = input.length > preLimit;
  const slice = preTruncated ? input.slice(0, preLimit) : input;
  const scrubbed = scrubber(slice).replace(/[\r\n\t]+/g, ' ').trim();
  if (scrubbed.length <= maxChars) {
    if (!preTruncated) return scrubbed;
    const room = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
    return `${scrubbed.slice(0, room)}${TRUNCATED_SUFFIX}`;
  }
  const room = Math.max(0, maxChars - TRUNCATED_SUFFIX.length);
  return `${scrubbed.slice(0, room)}${TRUNCATED_SUFFIX}`;
}

function scrubPendingQuestion(summary: PendingQuestionSummary | null | undefined): PendingQuestionSummary | null {
  if (!summary || !Array.isArray(summary.questions)) return null;
  const questions = summary.questions.slice(0, 10).map((q) => ({
    ...(q.header ? { header: scrubAndBound(q.header, 200, scrubInteractionText) } : {}),
    prompt: scrubAndBound(q.prompt ?? '', 1000, scrubInteractionText),
    ...(Array.isArray(q.options)
      ? {
          options: q.options.slice(0, 20).map((o) => ({
            label: scrubAndBound(o.label ?? '', 200, scrubInteractionText),
            ...(o.description ? { description: scrubAndBound(o.description, 400, scrubInteractionText) } : {}),
          })),
        }
      : {}),
    multiSelect: Boolean(q.multiSelect),
    allowFreeText: Boolean(q.allowFreeText),
    ...(typeof q.optionsTruncated === 'number' && q.optionsTruncated > 0 ? { optionsTruncated: Math.trunc(q.optionsTruncated) } : {}),
  }));
  return {
    questions,
    ...(summary.routedTo ? { routedTo: scrubAndBound(summary.routedTo, 200, scrubInteractionText) } : {}),
    ...(typeof summary.questionsTruncated === 'number' && summary.questionsTruncated > 0
      ? { questionsTruncated: Math.trunc(summary.questionsTruncated) }
      : {}),
    ...(summary.truncated ? { truncated: true } : {}),
  };
}

function scrubPendingPermission(summary: PendingPermissionSummary | null | undefined): PendingPermissionSummary | null {
  if (!summary || typeof summary.title !== 'string') return null;
  return {
    title: scrubAndBound(summary.title, 300, scrubInteractionText),
    ...(summary.toolName ? { toolName: scrubAndBound(summary.toolName, 120, scrubStructuredDetail) } : {}),
    ...(summary.description ? { description: scrubAndBound(summary.description, 500, scrubInteractionText) } : {}),
    ...(summary.reason ? { reason: scrubAndBound(summary.reason, 300, scrubInteractionText) } : {}),
    ...(summary.detail ? { detail: scrubAndBound(summary.detail, 600, scrubStructuredDetail) } : {}),
    ...(summary.truncated ? { truncated: true } : {}),
  };
}

function normalizeMachineId(machineId: string | undefined | null, fallback = 'local'): string {
  const raw = typeof machineId === 'string' ? machineId.trim().toLowerCase() : '';
  return raw ? boundPlainString(raw, MAX_ID_CHARS) : fallback;
}

function normalizeTarget(raw: unknown): ScribeTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kind = obj.kind;
  const machineId = typeof obj.machineId === 'string' && obj.machineId.trim()
    ? boundPlainString(obj.machineId.trim().toLowerCase(), MAX_ID_CHARS)
    : undefined;
  switch (kind) {
    case 'all_readable':
      return machineId ? { kind: 'all_readable', machineId } : { kind: 'all_readable' };
    case 'machine':
      return machineId ? { kind: 'machine', machineId } : null;
    case 'agent': {
      const agentId = typeof obj.agentId === 'string' && obj.agentId.trim()
        ? boundPlainString(obj.agentId.trim(), MAX_ID_CHARS)
        : '';
      if (!agentId) return null;
      return machineId ? { kind: 'agent', agentId, machineId } : { kind: 'agent', agentId };
    }
    case 'project': {
      const projectId = typeof obj.projectId === 'string' && obj.projectId.trim()
        ? boundPlainString(obj.projectId.trim(), MAX_ID_CHARS)
        : '';
      if (!projectId) return null;
      return machineId ? { kind: 'project', projectId, machineId } : { kind: 'project', projectId };
    }
    default:
      return null;
  }
}

function isValidAlertKind(value: unknown): value is ScribeInactivityAlertKind {
  return value === 'no_progress' || value === 'waiting_input' || value === 'queue_unpicked';
}

function normalizeThresholdMinutes(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(MAX_THRESHOLD_MINUTES, Math.max(MIN_THRESHOLD_MINUTES, value));
}

function normalizeRule(raw: unknown): ScribeInactivityRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? boundPlainString(obj.id, MAX_ID_CHARS) : '';
  if (!id) return null;
  if (!isValidAlertKind(obj.kind)) return null;
  const thresholdMinutes = normalizeThresholdMinutes(obj.thresholdMinutes);
  if (thresholdMinutes === null) return null;
  const rawTargets = Array.isArray(obj.targets) ? obj.targets : [];
  const targets: ScribeTarget[] = [];
  for (const t of rawTargets) {
    if (targets.length >= MAX_TARGETS_PER_RULE) break;
    const normalized = normalizeTarget(t);
    if (normalized) targets.push(normalized);
  }
  if (targets.length === 0) return null;
  const scribeId = typeof obj.scribeId === 'string' && obj.scribeId.trim()
    ? boundPlainString(obj.scribeId, MAX_ID_CHARS)
    : undefined;
  const label = typeof obj.label === 'string' && obj.label.trim()
    ? scrubAndBound(obj.label, MAX_LABEL_CHARS, scrubInteractionText)
    : undefined;
  return {
    id,
    ...(scribeId ? { scribeId } : {}),
    kind: obj.kind,
    thresholdMinutes,
    targets,
    notifyOnHostOffline: Boolean(obj.notifyOnHostOffline),
    ...(label ? { label } : {}),
  };
}

function normalizeLastEvent(raw: unknown): ScribeLastEventSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? boundPlainString(obj.type, 80) : '';
  const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : NaN;
  if (!type || !Number.isFinite(ts)) return undefined;
  const detail = typeof obj.detail === 'string' && obj.detail.trim()
    ? scrubAndBound(obj.detail, MAX_DETAIL_CHARS, scrubStructuredDetail)
    : undefined;
  return { type, ts, ...(detail ? { detail } : {}) };
}

function normalizeWait(raw: unknown, validRuleIds: ReadonlySet<string>): PersistedInactivityWait | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const key = typeof obj.key === 'string' ? boundPlainString(obj.key, MAX_ID_CHARS * 2) : '';
  const ruleId = typeof obj.ruleId === 'string' ? boundPlainString(obj.ruleId, MAX_ID_CHARS) : '';
  const agentId = typeof obj.agentId === 'string' ? boundPlainString(obj.agentId, MAX_ID_CHARS) : '';
  if (!key || !ruleId || !agentId || !validRuleIds.has(ruleId)) return null;
  if (!isValidAlertKind(obj.kind)) return null;
  const startedAt = typeof obj.startedAt === 'number' && Number.isFinite(obj.startedAt) ? obj.startedAt : NaN;
  const dueAt = typeof obj.dueAt === 'number' && Number.isFinite(obj.dueAt) ? obj.dueAt : NaN;
  if (!Number.isFinite(startedAt) || !Number.isFinite(dueAt)) return null;

  const machineId = normalizeMachineId(typeof obj.machineId === 'string' ? obj.machineId : 'local');
  const remote = Boolean(obj.remote);
  const scribeId = typeof obj.scribeId === 'string' && obj.scribeId.trim()
    ? boundPlainString(obj.scribeId, MAX_ID_CHARS)
    : undefined;
  const projectId = typeof obj.projectId === 'string' && obj.projectId.trim()
    ? boundPlainString(obj.projectId, MAX_ID_CHARS)
    : undefined;
  const messageId = typeof obj.messageId === 'string' && obj.messageId.trim()
    ? boundPlainString(obj.messageId, MAX_ID_CHARS)
    : undefined;
  const transport = obj.transport === 'local_chat' || obj.transport === 'annex' ? obj.transport : undefined;
  const pausedAt = typeof obj.pausedAt === 'number' && Number.isFinite(obj.pausedAt) ? obj.pausedAt : undefined;
  const remainingMs = typeof obj.remainingMs === 'number' && Number.isFinite(obj.remainingMs) && obj.remainingMs >= 0
    ? obj.remainingMs
    : undefined;
  const excludedSleepMs = typeof obj.excludedSleepMs === 'number' && Number.isFinite(obj.excludedSleepMs) && obj.excludedSleepMs >= 0
    ? obj.excludedSleepMs
    : undefined;
  const lastEvent = normalizeLastEvent(obj.lastEvent);
  const waitingReason = obj.waitingReason === 'question' || obj.waitingReason === 'permission'
    ? obj.waitingReason
    : undefined;
  const pendingQuestion = obj.pendingQuestion ? scrubPendingQuestion(obj.pendingQuestion as PendingQuestionSummary) : undefined;
  const pendingPermission = obj.pendingPermission ? scrubPendingPermission(obj.pendingPermission as PendingPermissionSummary) : undefined;

  return {
    key,
    ruleId,
    ...(scribeId ? { scribeId } : {}),
    kind: obj.kind,
    machineId,
    remote,
    agentId,
    ...(projectId ? { projectId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(transport ? { transport } : {}),
    startedAt,
    dueAt,
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    ...(remainingMs !== undefined ? { remainingMs } : {}),
    ...(excludedSleepMs !== undefined ? { excludedSleepMs } : {}),
    ...(lastEvent ? { lastEvent } : {}),
    ...(waitingReason ? { waitingReason } : {}),
    ...(pendingQuestion ? { pendingQuestion } : {}),
    ...(pendingPermission ? { pendingPermission } : {}),
  };
}

/** Validate and bound persisted state loaded from disk. */
export function sanitizeInactivityState(raw: Record<string, unknown> | undefined | null): InactivityEngineState {
  const empty: InactivityEngineState = { version: 1, rules: [], waits: [], offlineMachines: {} };
  if (!raw || typeof raw !== 'object') return empty;

  const rules: ScribeInactivityRule[] = [];
  const seenRuleIds = new Set<string>();
  if (Array.isArray(raw.rules)) {
    for (const item of raw.rules) {
      if (rules.length >= MAX_INACTIVITY_RULES) break;
      const rule = normalizeRule(item);
      if (!rule || seenRuleIds.has(rule.id)) continue;
      seenRuleIds.add(rule.id);
      rules.push(rule);
    }
  }

  const waits: PersistedInactivityWait[] = [];
  const seenWaitKeys = new Set<string>();
  if (Array.isArray(raw.waits)) {
    for (const item of raw.waits) {
      if (waits.length >= MAX_INACTIVITY_WAITS) break;
      const wait = normalizeWait(item, seenRuleIds);
      if (!wait || seenWaitKeys.has(wait.key)) continue;
      seenWaitKeys.add(wait.key);
      waits.push(wait);
    }
  }

  const offlineMachines: Record<string, OfflineMachineRecord> = {};
  if (raw.offlineMachines && typeof raw.offlineMachines === 'object') {
    let count = 0;
    for (const [rawId, value] of Object.entries(raw.offlineMachines as Record<string, unknown>)) {
      if (count >= MAX_OFFLINE_MACHINES) break;
      if (!value || typeof value !== 'object') continue;
      const machineId = normalizeMachineId(rawId, '');
      if (!machineId) continue;
      const rec = value as Record<string, unknown>;
      const since = typeof rec.since === 'number' && Number.isFinite(rec.since) ? rec.since : 0;
      const deviceName = typeof rec.deviceName === 'string' && rec.deviceName.trim()
        ? scrubAndBound(rec.deviceName, MAX_NAME_CHARS, scrubInteractionText)
        : machineId;
      const notifiedRuleIds = Array.isArray(rec.notifiedRuleIds)
        ? rec.notifiedRuleIds
            .filter((id): id is string => typeof id === 'string' && seenRuleIds.has(id))
            .slice(0, MAX_INACTIVITY_RULES)
        : [];
      offlineMachines[machineId] = { since, deviceName, notifiedRuleIds };
      count++;
    }
  }

  const lastClockAt = typeof raw.lastClockAt === 'number' && Number.isFinite(raw.lastClockAt)
    ? raw.lastClockAt
    : undefined;

  return {
    version: 1,
    rules,
    waits,
    offlineMachines,
    ...(lastClockAt !== undefined ? { lastClockAt } : {}),
  };
}

// ── Alert Formatting ─────────────────────────────────────────────────────────

function formatMinutes(ms: number): string {
  const mins = Math.max(0, ms) / 60_000;
  if (mins >= 10) return `${Math.round(mins)}m`;
  if (mins >= 1) return `${Math.round(mins * 10) / 10}m`;
  return `${Math.max(1, Math.round(ms / 1000))}s`;
}

function formatAlertSummary(
  alert: Omit<ScribeInactivityAlertPayload, 'summary'>,
  ruleLabel?: string,
): string {
  const targetLabel = alert.target.agentName
    ? `${alert.target.agentName} (${alert.target.agentId})`
    : (alert.target.agentId ?? alert.target.deviceName ?? alert.target.machineId);
  const hostSuffix = alert.target.remote
    ? ` on ${alert.target.deviceName ?? alert.target.machineId}`
    : '';
  const lines: string[] = [];

  switch (alert.alertKind) {
    case 'host_offline':
      lines.push(
        `[Scribe host_offline] Remote host ${alert.target.deviceName ?? alert.target.machineId} went offline; inactivity timers for this host are paused.`,
      );
      break;
    case 'no_progress':
      lines.push(
        `[Scribe inactivity: no_progress] ${targetLabel}${hostSuffix} has had no turn.ended or git.commit for ${formatMinutes(alert.elapsedQuietMs)} (threshold ${alert.thresholdMinutes}m).`,
      );
      break;
    case 'waiting_input':
      lines.push(
        `[Scribe inactivity: waiting_input] ${targetLabel}${hostSuffix} has been waiting on ${alert.waitingReason ?? 'input'} for ${formatMinutes(alert.elapsedQuietMs)} (threshold ${alert.thresholdMinutes}m).`,
      );
      break;
    case 'queue_unpicked':
      lines.push(
        `[Scribe inactivity: queue_unpicked] Queued message ${alert.messageId ?? '(unknown)'} (${alert.transport ?? 'local_chat'}) to ${targetLabel}${hostSuffix} remained unpicked for ${formatMinutes(alert.elapsedQuietMs)} (threshold ${alert.thresholdMinutes}m).`,
      );
      break;
  }

  if (ruleLabel) lines.push(`Rule: ${ruleLabel}`);
  if (alert.scribeId) lines.push(`Scribe: ${alert.scribeId}`);
  if (alert.lastObservedEvent) {
    const detail = alert.lastObservedEvent.detail ? ` (${alert.lastObservedEvent.detail})` : '';
    lines.push(`Last observed: ${alert.lastObservedEvent.type}${detail}`);
  }
  if (alert.pendingQuestion && alert.pendingQuestion.questions.length > 0) {
    const first = alert.pendingQuestion.questions[0];
    const header = first.header ? `${first.header}: ` : '';
    lines.push(`Pending question: ${header}${first.prompt}`);
    if (first.options && first.options.length > 0) {
      const opts = first.options.slice(0, 4).map((o) => o.label).join(' | ');
      lines.push(`Options: ${opts}`);
    }
  } else if (alert.pendingPermission) {
    const permDetail = alert.pendingPermission.detail ? ` — ${alert.pendingPermission.detail}` : '';
    lines.push(`Pending permission: ${alert.pendingPermission.title}${permDetail}`);
  }
  lines.push('Triage via Dispatcher before poking watched agents or escalating to the user.');

  const joined = lines.join('\n');
  if (joined.length <= MAX_ALERT_SUMMARY_CHARS) return joined;
  const room = Math.max(0, MAX_ALERT_SUMMARY_CHARS - TRUNCATED_SUFFIX.length);
  return `${joined.slice(0, room)}${TRUNCATED_SUFFIX}`;
}

// ── Engine ───────────────────────────────────────────────────────────────────

export class ScribeInactivityEngine {
  private rules = new Map<string, ScribeInactivityRule>();
  private waits = new Map<string, PersistedInactivityWait>();
  private offlineMachines = new Map<string, OfflineMachineRecord>();
  private alertListeners = new Set<(alert: ScribeInactivityAlertPayload) => void>();

  private started = false;
  private subscribed = false;
  private unsubCollector: (() => void) | null = null;
  private unsubApp: (() => void) | null = null;
  private unsubChat: (() => void) | null = null;

  private timer: unknown = null;
  private timerExpectedWakeAt: number | null = null;
  private lastClockAt: number;
  private alertSeq = 0;

  constructor(private readonly deps: ScribeInactivityEngineDeps) {
    this.lastClockAt = deps.clock.now();
  }

  private now(): number {
    return this.deps.clock.now();
  }

  private localMachine(): string {
    return normalizeMachineId(this.deps.localMachineId(), 'local');
  }

  private isRemoteMachine(machineId: string): boolean {
    const norm = normalizeMachineId(machineId, 'local');
    return norm !== 'local' && norm !== this.localMachine();
  }

  private reconnectGraceMs(): number {
    return this.deps.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /** Load persisted rules and waits, reconcile against live targets, and arm timers. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const now = this.now();
    this.lastClockAt = now;

    const loaded = sanitizeInactivityState(this.deps.storage.load() as unknown as Record<string, unknown>);
    this.rules.clear();
    this.waits.clear();
    this.offlineMachines.clear();

    for (const rule of loaded.rules) {
      this.rules.set(rule.id, rule);
    }
    for (const [machineId, rec] of Object.entries(loaded.offlineMachines)) {
      this.offlineMachines.set(machineId, { ...rec, notifiedRuleIds: [...rec.notifiedRuleIds] });
    }
    for (const wait of loaded.waits) {
      if (this.rules.has(wait.ruleId)) {
        this.waits.set(wait.key, { ...wait });
      }
    }

    if (this.rules.size === 0) {
      return;
    }

    // Re-register target sets with ScribeEventCollector and attach bus listeners.
    for (const rule of this.rules.values()) {
      this.registerCollectorTargets(rule);
    }
    this.ensureSubscribed();

    // Reconcile restored waits against live runtime state:
    // - Drop local waits whose target agent is NOT currently running (e.g. asleep across restart).
    // - Pause remote waits whose host is known offline.
    // - Arm no_progress waits for awake targets not already covered by a persisted wait.
    let changed = false;
    for (const [key, wait] of [...this.waits.entries()]) {
      if (!wait.remote) {
        if (!this.deps.isLocalAgentRunning(wait.agentId)) {
          this.waits.delete(key);
          changed = true;
          continue;
        }
        if (wait.kind === 'waiting_input' && wait.waitingReason) {
          const stillWaiting = this.deps.hasLocalPendingInteraction(wait.agentId, wait.waitingReason);
          if (stillWaiting === false) {
            this.waits.delete(key);
            changed = true;
            continue;
          }
        }
        if (wait.kind === 'queue_unpicked' && wait.messageId) {
          const stillQueued = this.deps.isLocalMessageStillQueued(wait.agentId, wait.messageId);
          if (stillQueued === false) {
            this.waits.delete(key);
            changed = true;
            continue;
          }
        }
      } else {
        const hostOnline = this.deps.isRemoteHostOnline(wait.machineId);
        if (hostOnline === false && wait.pausedAt === undefined) {
          wait.pausedAt = now;
          wait.remainingMs = Math.max(0, wait.dueAt - now);
          changed = true;
        }
      }
    }

    if (this.armNoProgressForAwakeTargets(now)) {
      changed = true;
    }

    if (changed) this.persist();
    this.evaluateDueWaits(now);
    this.armTimer();
  }

  /** Stop timers and detach all listeners without discarding persisted waits. */
  stop(): void {
    this.clearTimer();
    this.detachListeners();
    for (const ruleId of this.rules.keys()) {
      this.deps.collector.unregisterTargets(`${COLLECTOR_REG_PREFIX}${ruleId}`);
    }
    this.started = false;
  }

  // ── Rule Registration API ──────────────────────────────────────────────────

  registerRule(input: ScribeInactivityRule): () => void {
    const rule = normalizeRule(input);
    if (!rule) {
      throw new Error('Invalid inactivity rule: requires id, valid kind, positive thresholdMinutes, and at least one target.');
    }
    if (!this.rules.has(rule.id) && this.rules.size >= MAX_INACTIVITY_RULES) {
      throw new Error(`Maximum inactivity rule limit (${MAX_INACTIVITY_RULES}) reached.`);
    }

    const now = this.now();
    this.lastClockAt = now;

    // If replacing an existing rule, drop stale waits from the old definition.
    if (this.rules.has(rule.id)) {
      this.dropWaitsForRule(rule.id);
    }

    this.rules.set(rule.id, rule);
    if (this.started) {
      this.registerCollectorTargets(rule);
      this.ensureSubscribed();
      if (rule.kind === 'no_progress') {
        this.armNoProgressForRule(rule, now);
      }
      this.armTimer();
    }
    this.persist();

    return () => {
      this.unregisterRule(rule.id);
    };
  }

  registerScribeAlerts(
    scribeId: string,
    defaultTargets: readonly ScribeTarget[],
    alerts: readonly ScribeInactivityAlert[],
    label?: string,
  ): () => void {
    const registeredIds: string[] = [];
    for (const alert of alerts) {
      const targets = alert.targets && alert.targets.length > 0 ? alert.targets : [...defaultTargets];
      const ruleId = `${scribeId}:${alert.id}`;
      this.registerRule({
        id: ruleId,
        scribeId,
        kind: alert.kind,
        thresholdMinutes: alert.thresholdMinutes,
        targets,
        notifyOnHostOffline: Boolean(alert.notifyOnHostOffline),
        ...(label ? { label } : {}),
      });
      registeredIds.push(ruleId);
    }
    return () => {
      for (const id of registeredIds) this.unregisterRule(id);
    };
  }

  unregisterRule(ruleId: string): boolean {
    const id = boundPlainString(ruleId, MAX_ID_CHARS);
    if (!this.rules.delete(id)) return false;

    this.dropWaitsForRule(id);
    for (const rec of this.offlineMachines.values()) {
      rec.notifiedRuleIds = rec.notifiedRuleIds.filter((r) => r !== id);
    }
    this.deps.collector.unregisterTargets(`${COLLECTOR_REG_PREFIX}${id}`);

    if (this.rules.size === 0) {
      this.clearTimer();
      this.detachListeners();
    } else {
      this.armTimer();
    }
    this.persist();
    return true;
  }

  unregisterScribeRules(scribeId: string): number {
    let removed = 0;
    for (const rule of [...this.rules.values()]) {
      if (rule.scribeId === scribeId) {
        if (this.unregisterRule(rule.id)) removed++;
      }
    }
    return removed;
  }

  listRules(): ScribeInactivityRule[] {
    return [...this.rules.values()].map((r) => ({ ...r, targets: r.targets.map((t) => ({ ...t })) }));
  }

  listWaits(): PersistedInactivityWait[] {
    return [...this.waits.values()].map((w) => ({ ...w }));
  }

  listOfflineMachines(): Record<string, OfflineMachineRecord> {
    const out: Record<string, OfflineMachineRecord> = {};
    for (const [machineId, rec] of this.offlineMachines.entries()) {
      out[machineId] = { ...rec, notifiedRuleIds: [...rec.notifiedRuleIds] };
    }
    return out;
  }

  hasActiveRules(): boolean {
    return this.rules.size > 0;
  }

  onAlert(listener: (alert: ScribeInactivityAlertPayload) => void): () => void {
    this.alertListeners.add(listener);
    return () => {
      this.alertListeners.delete(listener);
    };
  }

  // ── OS Sleep/Wake & Wall-Clock Reconciliation ──────────────────────────────

  /**
   * Reconcile persisted waits after local OS sleep/wake (`app.returned`,
   * `powerMonitor` resume, or a detected wall-clock jump).
   *
   * - Local targets that are no longer running (asleep) have their waits
   *   dropped immediately so waking a laptop never false-fires on sleeping agents.
   * - Local targets that are still running have the OS sleep gap excluded from
   *   their countdown (re-anchored from pre-sleep remaining time).
   * - Remote targets whose host is offline are paused; remote targets whose
   *   host reachability is unknown (`undefined` during reconnect) receive a
   *   bounded reconnect grace deferral.
   */
  reconcileAfterWake(reason: ScribeInactivityWakeReason = 'power_resume'): void {
    if (!this.started || this.rules.size === 0) return;
    const now = this.now();
    const sleepGapMs = Math.max(0, now - this.lastClockAt);
    this.lastClockAt = now;

    let changed = false;
    for (const [key, wait] of [...this.waits.entries()]) {
      const rule = this.rules.get(wait.ruleId);
      if (!rule) {
        this.waits.delete(key);
        changed = true;
        continue;
      }

      if (!wait.remote) {
        if (!this.deps.isLocalAgentRunning(wait.agentId)) {
          this.waits.delete(key);
          changed = true;
          continue;
        }
        if (wait.kind === 'waiting_input' && wait.waitingReason) {
          if (this.deps.hasLocalPendingInteraction(wait.agentId, wait.waitingReason) === false) {
            this.waits.delete(key);
            changed = true;
            continue;
          }
        }
        if (wait.kind === 'queue_unpicked' && wait.messageId) {
          if (this.deps.isLocalMessageStillQueued(wait.agentId, wait.messageId) === false) {
            this.waits.delete(key);
            changed = true;
            continue;
          }
        }
        if (sleepGapMs > 0) {
          const thresholdMs = rule.thresholdMinutes * 60_000;
          const remainingBeforeSleep = Math.min(
            thresholdMs,
            Math.max(0, wait.dueAt - (now - sleepGapMs)),
          );
          wait.dueAt = now + remainingBeforeSleep;
          wait.excludedSleepMs = (wait.excludedSleepMs ?? 0) + sleepGapMs;
          changed = true;
        }
      } else {
        if (wait.pausedAt !== undefined) continue;
        const online = this.deps.isRemoteHostOnline(wait.machineId);
        if (online === false) {
          wait.pausedAt = now;
          wait.remainingMs = Math.max(0, wait.dueAt - (now - sleepGapMs));
          changed = true;
        } else if (online === undefined) {
          const deferred = now + this.reconnectGraceMs();
          if (wait.dueAt < deferred) {
            wait.dueAt = deferred;
            changed = true;
          }
        }
      }
    }

    if (changed) {
      appLog(NS, 'debug', 'Reconciled Scribe inactivity waits after wake', {
        meta: { reason, sleepGapMs, remainingWaits: this.waits.size },
      });
      this.persist();
    }

    this.evaluateDueWaits(now);
    this.armTimer();
  }

  // ── Internal Subscriptions & Target Matching ───────────────────────────────

  private registerCollectorTargets(rule: ScribeInactivityRule): void {
    this.deps.collector.registerTargets(
      `${COLLECTOR_REG_PREFIX}${rule.id}`,
      rule.targets,
      'inactivity_rule',
    );
  }

  private ensureSubscribed(): void {
    if (this.subscribed) return;
    this.subscribed = true;
    this.unsubCollector = this.deps.collector.onCollectedEvent((event) => {
      this.handleCollectedEvent(event);
    });
    this.unsubApp = this.deps.onAppEvent((event) => {
      if (event.type === 'app.returned') {
        this.reconcileAfterWake('app_returned');
      }
    });
    this.unsubChat = this.deps.onChatEvent((event) => {
      this.handleChatEvent(event);
    });
  }

  private detachListeners(): void {
    if (!this.subscribed) return;
    this.subscribed = false;
    this.unsubCollector?.();
    this.unsubApp?.();
    this.unsubChat?.();
    this.unsubCollector = null;
    this.unsubApp = null;
    this.unsubChat = null;
  }

  private targetMatches(
    target: ScribeTarget,
    query: { agentId: string | null; projectId: string | null; machineId: string },
  ): boolean {
    const queryMachine = normalizeMachineId(query.machineId, this.localMachine());
    if (target.machineId) {
      const targetMachine = normalizeMachineId(target.machineId);
      const bothLocal = !this.isRemoteMachine(targetMachine) && !this.isRemoteMachine(queryMachine);
      if (!bothLocal && targetMachine !== queryMachine) return false;
    }
    switch (target.kind) {
      case 'all_readable':
        return true;
      case 'machine':
        return normalizeMachineId(target.machineId) === queryMachine;
      case 'agent':
        return query.agentId !== null && target.agentId === query.agentId;
      case 'project':
        return query.projectId !== null && target.projectId === query.projectId;
    }
  }

  private ruleCoversAgent(
    rule: ScribeInactivityRule,
    query: { agentId: string; projectId: string | null; machineId: string },
  ): boolean {
    return rule.targets.some((t) => this.targetMatches(t, query));
  }

  private ruleCoversMachine(rule: ScribeInactivityRule, machineId: string): boolean {
    const norm = normalizeMachineId(machineId);
    return rule.targets.some((t) => {
      if (t.kind === 'machine') return normalizeMachineId(t.machineId) === norm;
      if (t.kind === 'all_readable') return !t.machineId || normalizeMachineId(t.machineId) === norm;
      return Boolean(t.machineId && normalizeMachineId(t.machineId) === norm);
    });
  }

  // ── Event Handlers ─────────────────────────────────────────────────────────

  private handleChatEvent(event: ChatEvent): void {
    if (!this.started || this.rules.size === 0) return;
    if (event.type !== 'question_resolved' && event.type !== 'permission_resolved') return;
    const reason: 'question' | 'permission' = event.type === 'question_resolved' ? 'question' : 'permission';
    let changed = false;
    for (const [key, wait] of [...this.waits.entries()]) {
      if (wait.kind === 'waiting_input' && !wait.remote && wait.agentId === event.agentId && wait.waitingReason === reason) {
        this.waits.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleCollectedEvent(event: ScribeCollectedEvent): void {
    if (!this.started || this.rules.size === 0) return;
    const now = this.now();
    this.lastClockAt = now;

    if (event.type === 'device.offline') {
      this.handleDeviceOffline(normalizeMachineId(event.machineId), event.deviceName, now);
      return;
    }
    if (event.type === 'device.online') {
      this.handleDeviceOnline(normalizeMachineId(event.machineId), now);
      return;
    }

    const machineId = normalizeMachineId(event.machineId, this.localMachine());
    const remote = this.isRemoteMachine(machineId);

    switch (event.type) {
      case 'agent.awake':
        this.handleAgentAwake(event.agentId, event.projectId, machineId, remote, event.ts);
        return;

      case 'turn.started':
        this.handleTurnStarted(event.agentId, event.projectId, machineId, remote, event.ts);
        return;

      case 'turn.ended':
        this.handleProgressEvent(
          event.agentId,
          event.projectId,
          machineId,
          remote,
          event.ts,
          { type: 'turn.ended', ts: event.ts, detail: event.outcome },
        );
        this.dropWaitsWhere((w) => w.kind === 'waiting_input' && w.machineId === machineId && w.agentId === event.agentId);
        return;

      case 'git.commit':
        this.handleGitCommit(event.agentId, event.projectId, machineId, remote, event.ts, event.branch);
        return;

      case 'agent.asleep':
      case 'agent.deleted':
      case 'agent.quick_finished':
      case 'helper.finished':
        this.handleAgentStopped(event.agentId, machineId, event.type === 'agent.deleted');
        return;

      case 'agent.waiting':
        this.handleAgentWaiting(
          event.agentId,
          event.projectId,
          machineId,
          remote,
          event.ts,
          event.reason,
          event.pendingQuestion,
          event.pendingPermission,
        );
        return;

      case 'message.queue':
        this.handleMessageQueue(
          event.agentId,
          event.projectId,
          machineId,
          remote,
          event.ts,
          event.queuedAt,
          event.messageId,
          event.transport,
          event.state,
        );
        return;

      default:
        return;
    }
  }

  private waitKey(ruleId: string, kind: ScribeInactivityAlertKind, machineId: string, agentId: string, messageId?: string): string {
    return `${ruleId}|${kind}|${machineId}|${agentId}|${messageId ?? ''}`;
  }

  private armNoProgressForAwakeTargets(now: number): boolean {
    let changed = false;
    for (const rule of this.rules.values()) {
      if (rule.kind !== 'no_progress') continue;
      if (this.armNoProgressForRule(rule, now)) changed = true;
    }
    return changed;
  }

  private armNoProgressForRule(rule: ScribeInactivityRule, now: number): boolean {
    let changed = false;
    const awake = this.deps.listAwakeTargets();
    for (const target of awake) {
      const machineId = normalizeMachineId(target.machineId, this.localMachine());
      if (!this.ruleCoversAgent(rule, { agentId: target.agentId, projectId: target.projectId, machineId })) {
        continue;
      }
      const key = this.waitKey(rule.id, 'no_progress', machineId, target.agentId);
      if (this.waits.has(key)) continue;
      const thresholdMs = rule.thresholdMinutes * 60_000;
      const offline = target.remote && (this.offlineMachines.has(machineId) || this.deps.isRemoteHostOnline(machineId) === false);
      const wait: PersistedInactivityWait = {
        key,
        ruleId: rule.id,
        ...(rule.scribeId ? { scribeId: rule.scribeId } : {}),
        kind: 'no_progress',
        machineId,
        remote: target.remote,
        agentId: target.agentId,
        ...(target.projectId ? { projectId: target.projectId } : {}),
        startedAt: now,
        dueAt: now + thresholdMs,
        ...(offline ? { pausedAt: now, remainingMs: thresholdMs } : {}),
        lastEvent: { type: 'agent.awake', ts: now },
      };
      if (this.putWait(wait)) changed = true;
    }
    return changed;
  }

  private handleAgentAwake(
    agentId: string,
    projectId: string | null,
    machineId: string,
    remote: boolean,
    ts: number,
  ): void {
    let changed = false;
    for (const rule of this.rules.values()) {
      if (rule.kind !== 'no_progress') continue;
      if (!this.ruleCoversAgent(rule, { agentId, projectId, machineId })) continue;
      const key = this.waitKey(rule.id, 'no_progress', machineId, agentId);
      const thresholdMs = rule.thresholdMinutes * 60_000;
      const offline = remote && this.offlineMachines.has(machineId);
      const wait: PersistedInactivityWait = {
        key,
        ruleId: rule.id,
        ...(rule.scribeId ? { scribeId: rule.scribeId } : {}),
        kind: 'no_progress',
        machineId,
        remote,
        agentId,
        ...(projectId ? { projectId } : {}),
        startedAt: ts,
        dueAt: ts + thresholdMs,
        ...(offline ? { pausedAt: ts, remainingMs: thresholdMs } : {}),
        lastEvent: { type: 'agent.awake', ts },
      };
      if (this.putWait(wait)) changed = true;
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleTurnStarted(
    agentId: string,
    projectId: string | null,
    machineId: string,
    remote: boolean,
    ts: number,
  ): void {
    let changed = this.dropWaitsWhere(
      (w) => w.kind === 'waiting_input' && w.machineId === machineId && w.agentId === agentId,
      false,
    );
    for (const rule of this.rules.values()) {
      if (rule.kind !== 'no_progress') continue;
      if (!this.ruleCoversAgent(rule, { agentId, projectId, machineId })) continue;
      const key = this.waitKey(rule.id, 'no_progress', machineId, agentId);
      const existing = this.waits.get(key);
      if (existing) {
        existing.lastEvent = { type: 'turn.started', ts };
        changed = true;
      } else {
        const thresholdMs = rule.thresholdMinutes * 60_000;
        const offline = remote && this.offlineMachines.has(machineId);
        if (this.putWait({
          key,
          ruleId: rule.id,
          ...(rule.scribeId ? { scribeId: rule.scribeId } : {}),
          kind: 'no_progress',
          machineId,
          remote,
          agentId,
          ...(projectId ? { projectId } : {}),
          startedAt: ts,
          dueAt: ts + thresholdMs,
          ...(offline ? { pausedAt: ts, remainingMs: thresholdMs } : {}),
          lastEvent: { type: 'turn.started', ts },
        })) {
          changed = true;
        }
      }
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleProgressEvent(
    agentId: string,
    projectId: string | null,
    machineId: string,
    remote: boolean,
    ts: number,
    lastEvent: ScribeLastEventSummary,
  ): void {
    let changed = false;
    for (const rule of this.rules.values()) {
      if (rule.kind !== 'no_progress') continue;
      if (!this.ruleCoversAgent(rule, { agentId, projectId, machineId })) continue;
      const key = this.waitKey(rule.id, 'no_progress', machineId, agentId);
      const thresholdMs = rule.thresholdMinutes * 60_000;
      const offline = remote && this.offlineMachines.has(machineId);
      const wait: PersistedInactivityWait = {
        key,
        ruleId: rule.id,
        ...(rule.scribeId ? { scribeId: rule.scribeId } : {}),
        kind: 'no_progress',
        machineId,
        remote,
        agentId,
        ...(projectId ? { projectId } : {}),
        startedAt: ts,
        dueAt: ts + thresholdMs,
        ...(offline ? { pausedAt: ts, remainingMs: thresholdMs } : {}),
        lastEvent,
      };
      if (this.putWait(wait)) changed = true;
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleGitCommit(
    agentId: string | null,
    projectId: string | null,
    machineId: string,
    remote: boolean,
    ts: number,
    branch: string,
  ): void {
    const lastEvent: ScribeLastEventSummary = {
      type: 'git.commit',
      ts,
      detail: scrubAndBound(branch, 120, scrubStructuredDetail),
    };
    if (agentId) {
      this.handleProgressEvent(agentId, projectId, machineId, remote, ts, lastEvent);
      return;
    }
    if (!projectId) return;
    let changed = false;
    for (const wait of this.waits.values()) {
      if (wait.kind !== 'no_progress') continue;
      if (wait.machineId !== machineId || wait.projectId !== projectId) continue;
      const rule = this.rules.get(wait.ruleId);
      if (!rule) continue;
      const thresholdMs = rule.thresholdMinutes * 60_000;
      wait.startedAt = ts;
      wait.dueAt = ts + thresholdMs;
      delete wait.excludedSleepMs;
      if (wait.pausedAt !== undefined) {
        wait.remainingMs = thresholdMs;
      }
      wait.lastEvent = lastEvent;
      changed = true;
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleAgentStopped(agentId: string, machineId: string, deleted: boolean): void {
    this.dropWaitsWhere((w) => {
      if (w.machineId !== machineId || w.agentId !== agentId) return false;
      if (deleted) return true;
      return w.kind === 'no_progress' || w.kind === 'waiting_input';
    });
  }

  private handleAgentWaiting(
    agentId: string,
    projectId: string | null,
    machineId: string,
    remote: boolean,
    ts: number,
    reason: 'question' | 'permission',
    pendingQuestion: PendingQuestionSummary | null,
    pendingPermission: PendingPermissionSummary | null,
  ): void {
    const scrubbedQuestion = scrubPendingQuestion(pendingQuestion);
    const scrubbedPermission = scrubPendingPermission(pendingPermission);
    let changed = false;
    for (const rule of this.rules.values()) {
      if (rule.kind !== 'waiting_input') continue;
      if (!this.ruleCoversAgent(rule, { agentId, projectId, machineId })) continue;
      const key = this.waitKey(rule.id, 'waiting_input', machineId, agentId);
      const existing = this.waits.get(key);
      if (existing) {
        // Keep existing startedAt/dueAt so repeated snapshots cannot starve the timer.
        existing.waitingReason = reason;
        existing.pendingQuestion = scrubbedQuestion;
        existing.pendingPermission = scrubbedPermission;
        existing.lastEvent = { type: 'agent.waiting', ts, detail: reason };
        changed = true;
        continue;
      }
      const thresholdMs = rule.thresholdMinutes * 60_000;
      const offline = remote && this.offlineMachines.has(machineId);
      if (this.putWait({
        key,
        ruleId: rule.id,
        ...(rule.scribeId ? { scribeId: rule.scribeId } : {}),
        kind: 'waiting_input',
        machineId,
        remote,
        agentId,
        ...(projectId ? { projectId } : {}),
        startedAt: ts,
        dueAt: ts + thresholdMs,
        ...(offline ? { pausedAt: ts, remainingMs: thresholdMs } : {}),
        lastEvent: { type: 'agent.waiting', ts, detail: reason },
        waitingReason: reason,
        pendingQuestion: scrubbedQuestion,
        pendingPermission: scrubbedPermission,
      })) {
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleMessageQueue(
    agentId: string,
    projectId: string | null,
    machineId: string,
    remote: boolean,
    ts: number,
    queuedAt: number | null,
    messageId: string,
    transport: 'local_chat' | 'annex',
    state: string,
  ): void {
    const normMessageId = boundPlainString(messageId, MAX_ID_CHARS);
    if (!normMessageId) return;

    if (state !== 'queued') {
      this.dropWaitsWhere(
        (w) => w.kind === 'queue_unpicked'
          && w.machineId === machineId
          && w.agentId === agentId
          && w.messageId === normMessageId,
      );
      return;
    }

    const start = typeof queuedAt === 'number' && Number.isFinite(queuedAt) ? queuedAt : ts;
    let changed = false;
    for (const rule of this.rules.values()) {
      if (rule.kind !== 'queue_unpicked') continue;
      if (!this.ruleCoversAgent(rule, { agentId, projectId, machineId })) continue;
      const key = this.waitKey(rule.id, 'queue_unpicked', machineId, agentId, normMessageId);
      if (this.waits.has(key)) continue;
      const thresholdMs = rule.thresholdMinutes * 60_000;
      const offline = remote && this.offlineMachines.has(machineId);
      if (this.putWait({
        key,
        ruleId: rule.id,
        ...(rule.scribeId ? { scribeId: rule.scribeId } : {}),
        kind: 'queue_unpicked',
        machineId,
        remote,
        agentId,
        ...(projectId ? { projectId } : {}),
        messageId: normMessageId,
        transport,
        startedAt: start,
        dueAt: start + thresholdMs,
        ...(offline ? { pausedAt: ts, remainingMs: Math.max(0, start + thresholdMs - ts) } : {}),
        lastEvent: { type: 'message.queue', ts, detail: `${transport}:queued` },
      })) {
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.armTimer();
    }
  }

  private handleDeviceOffline(machineId: string, rawDeviceName: string, now: number): void {
    if (!this.isRemoteMachine(machineId)) return;
    const deviceName = scrubAndBound(rawDeviceName || machineId, MAX_NAME_CHARS, scrubInteractionText) || machineId;
    let record = this.offlineMachines.get(machineId);
    if (!record) {
      if (this.offlineMachines.size >= MAX_OFFLINE_MACHINES) {
        const oldest = this.offlineMachines.keys().next().value;
        if (oldest) this.offlineMachines.delete(oldest);
      }
      record = { since: now, deviceName, notifiedRuleIds: [] };
      this.offlineMachines.set(machineId, record);
    } else {
      record.deviceName = deviceName;
    }

    // Pause every active wait belonging to this remote host so it does not false-fire.
    for (const wait of this.waits.values()) {
      if (wait.remote && wait.machineId === machineId && wait.pausedAt === undefined) {
        wait.pausedAt = now;
        wait.remainingMs = Math.max(0, wait.dueAt - now);
      }
    }

    // Emit a distinct deduplicated host_offline alert for each covering rule with notifyOnHostOffline.
    const alertsToEmit: Array<{ rule: ScribeInactivityRule; alert: ScribeInactivityAlertPayload }> = [];
    for (const rule of this.rules.values()) {
      if (!rule.notifyOnHostOffline) continue;
      if (!this.ruleCoversMachine(rule, machineId)) continue;
      if (record.notifiedRuleIds.includes(rule.id)) continue;
      record.notifiedRuleIds.push(rule.id);

      const base: Omit<ScribeInactivityAlertPayload, 'summary'> = {
        version: 1,
        alertId: this.nextAlertId(),
        alertKind: 'host_offline',
        ruleId: rule.id,
        scribeId: rule.scribeId ?? null,
        target: {
          agentId: null,
          agentName: null,
          projectId: null,
          machineId,
          remote: true,
          deviceName,
        },
        thresholdMinutes: rule.thresholdMinutes,
        startedAt: record.since,
        firedAt: now,
        elapsedQuietMs: Math.max(0, now - record.since),
        lastObservedEvent: { type: 'device.offline', ts: now, detail: deviceName },
        waitingReason: null,
        pendingQuestion: null,
        pendingPermission: null,
        messageId: null,
        transport: null,
      };
      alertsToEmit.push({
        rule,
        alert: { ...base, summary: formatAlertSummary(base, rule.label) },
      });
    }

    this.persist();
    this.armTimer();

    for (const { alert } of alertsToEmit) {
      this.dispatchAlert(alert);
    }
  }

  private handleDeviceOnline(machineId: string, now: number): void {
    if (!this.isRemoteMachine(machineId)) return;
    let changed = this.offlineMachines.delete(machineId);
    for (const wait of this.waits.values()) {
      if (wait.remote && wait.machineId === machineId && wait.pausedAt !== undefined) {
        const rule = this.rules.get(wait.ruleId);
        const fallbackMs = rule ? rule.thresholdMinutes * 60_000 : 60_000;
        const remaining = wait.remainingMs !== undefined ? Math.max(0, wait.remainingMs) : fallbackMs;
        wait.dueAt = now + remaining;
        delete wait.pausedAt;
        delete wait.remainingMs;
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.evaluateDueWaits(now);
      this.armTimer();
    }
  }

  // ── Wait Evaluation & Timer Scheduling ─────────────────────────────────────

  private putWait(wait: PersistedInactivityWait): boolean {
    if (!this.waits.has(wait.key) && this.waits.size >= MAX_INACTIVITY_WAITS) {
      return false;
    }
    this.waits.set(wait.key, wait);
    return true;
  }

  private dropWaitsForRule(ruleId: string): boolean {
    return this.dropWaitsWhere((w) => w.ruleId === ruleId, false);
  }

  private dropWaitsWhere(predicate: (wait: PersistedInactivityWait) => boolean, persistAndArm = true): boolean {
    let changed = false;
    for (const [key, wait] of [...this.waits.entries()]) {
      if (predicate(wait)) {
        this.waits.delete(key);
        changed = true;
      }
    }
    if (changed && persistAndArm) {
      this.persist();
      this.armTimer();
    }
    return changed;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.deps.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerExpectedWakeAt = null;
  }

  private armTimer(): void {
    this.clearTimer();
    if (!this.started || this.waits.size === 0) return;

    let earliest: number | null = null;
    for (const wait of this.waits.values()) {
      if (wait.pausedAt !== undefined) continue;
      if (earliest === null || wait.dueAt < earliest) earliest = wait.dueAt;
    }
    if (earliest === null) return;

    const now = this.now();
    // Cap timer sleep at MAX_TIMER_STEP_MS while waits are active so OS-sleep
    // wall-clock jumps are detected accurately even without an OS resume event.
    const rawDelay = Math.max(0, earliest - now);
    const stepDelay = Math.min(rawDelay, MAX_TIMER_STEP_MS, MAX_TIMER_MS);
    this.timerExpectedWakeAt = now + stepDelay;
    this.timer = this.deps.clock.setTimeout(() => {
      this.onTimerTick();
    }, stepDelay);
  }

  private onTimerTick(): void {
    const expected = this.timerExpectedWakeAt;
    this.timer = null;
    this.timerExpectedWakeAt = null;
    if (!this.started) return;

    const now = this.now();
    if (expected !== null && now - expected > CLOCK_JUMP_TOLERANCE_MS) {
      this.reconcileAfterWake('clock_jump');
      return;
    }

    this.lastClockAt = now;
    this.evaluateDueWaits(now);
    this.armTimer();
  }

  private evaluateDueWaits(now: number): void {
    const due: PersistedInactivityWait[] = [];
    for (const wait of this.waits.values()) {
      if (wait.pausedAt !== undefined) continue;
      if (wait.dueAt <= now) due.push(wait);
    }
    if (due.length === 0) return;

    due.sort((a, b) => a.dueAt - b.dueAt);
    const alertsToEmit: ScribeInactivityAlertPayload[] = [];
    let stateChanged = false;

    for (const wait of due) {
      const rule = this.rules.get(wait.ruleId);
      if (!rule) {
        this.waits.delete(wait.key);
        stateChanged = true;
        continue;
      }

      // Remote host check: pause if offline, defer briefly if reachability unknown.
      if (wait.remote) {
        if (this.offlineMachines.has(wait.machineId) || this.deps.isRemoteHostOnline(wait.machineId) === false) {
          wait.pausedAt = now;
          wait.remainingMs = 0;
          stateChanged = true;
          continue;
        }
        if (this.deps.isRemoteHostOnline(wait.machineId) === undefined) {
          wait.dueAt = now + this.reconnectGraceMs();
          stateChanged = true;
          continue;
        }
      }

      // Consume the wait (PersistedWait semantics: fires once per stall stretch).
      this.waits.delete(wait.key);
      stateChanged = true;

      if (!this.conditionHolds(wait)) continue;

      const rawName = this.deps.agentName(wait.agentId, wait.machineId);
      const agentName = rawName ? scrubAndBound(rawName, MAX_NAME_CHARS, scrubInteractionText) : null;
      const elapsedQuietMs = Math.max(0, now - wait.startedAt - (wait.excludedSleepMs ?? 0));
      const base: Omit<ScribeInactivityAlertPayload, 'summary'> = {
        version: 1,
        alertId: this.nextAlertId(),
        alertKind: wait.kind,
        ruleId: rule.id,
        scribeId: rule.scribeId ?? wait.scribeId ?? null,
        target: {
          agentId: wait.agentId,
          agentName,
          projectId: wait.projectId ?? null,
          machineId: wait.machineId,
          remote: wait.remote,
          deviceName: null,
        },
        thresholdMinutes: rule.thresholdMinutes,
        startedAt: wait.startedAt,
        firedAt: now,
        elapsedQuietMs,
        lastObservedEvent: wait.lastEvent ?? null,
        waitingReason: wait.waitingReason ?? null,
        pendingQuestion: wait.pendingQuestion ?? null,
        pendingPermission: wait.pendingPermission ?? null,
        messageId: wait.messageId ?? null,
        transport: wait.transport ?? null,
      };
      alertsToEmit.push({ ...base, summary: formatAlertSummary(base, rule.label) });
    }

    if (stateChanged) this.persist();
    for (const alert of alertsToEmit) {
      this.dispatchAlert(alert);
    }
  }

  private conditionHolds(wait: PersistedInactivityWait): boolean {
    if (!wait.remote) {
      switch (wait.kind) {
        case 'no_progress':
          return this.deps.isLocalAgentRunning(wait.agentId);
        case 'waiting_input': {
          if (!this.deps.isLocalAgentRunning(wait.agentId)) return false;
          if (wait.waitingReason) {
            const pending = this.deps.hasLocalPendingInteraction(wait.agentId, wait.waitingReason);
            if (pending === false) return false;
          }
          return true;
        }
        case 'queue_unpicked': {
          if (wait.messageId) {
            const queued = this.deps.isLocalMessageStillQueued(wait.agentId, wait.messageId);
            if (queued === false) return false;
          }
          return true;
        }
      }
    }

    // Remote target
    if (wait.kind === 'no_progress' || wait.kind === 'waiting_input') {
      const running = this.deps.isRemoteAgentRunning(wait.machineId, wait.agentId);
      if (running === false) return false;
    }
    return true;
  }

  // ── Dispatcher-First Delivery & Persistence ────────────────────────────────

  private nextAlertId(): string {
    this.alertSeq += 1;
    return `scribe_alert_${this.now().toString(36)}_${this.alertSeq.toString(36)}`;
  }

  private dispatchAlert(alert: ScribeInactivityAlertPayload): void {
    for (const listener of [...this.alertListeners]) {
      try {
        listener(alert);
      } catch {
        // telemetry-exempt: an observer failure must never block Dispatcher delivery
      }
    }

    void this.deps.deliverToDispatcherController({ alert, text: alert.summary }).catch((err) => {
      // telemetry-exempt: logged; delivery failures must never crash the main-process engine
      appLog(NS, 'warn', 'Failed to deliver Scribe inactivity alert to Dispatcher', {
        meta: {
          alertKind: alert.alertKind,
          ruleId: alert.ruleId,
          error: err instanceof Error ? err.name : 'unknown',
        },
      });
    });
  }

  private persist(): void {
    const state: InactivityEngineState = {
      version: 1,
      rules: [...this.rules.values()],
      waits: [...this.waits.values()],
      offlineMachines: Object.fromEntries(this.offlineMachines.entries()),
      lastClockAt: this.lastClockAt,
    };
    try {
      this.deps.storage.save(state);
    } catch (err) {
      // telemetry-exempt: logged; in-memory countdowns remain active
      appLog(NS, 'warn', 'Failed to persist Scribe inactivity waits', {
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

// ── Default Production Wiring ────────────────────────────────────────────────

const inactivityWaitStore = createSettingsStore<InactivityEngineState>(
  STORE_FILE,
  { version: 1, rules: [], waits: [], offlineMachines: {} },
  (raw) => sanitizeInactivityState(raw),
  {
    atomic: true,
    onLoad: (result) => {
      if (!('error' in result) || (result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      try {
        backupUnreadableSettings(STORE_FILE);
      } catch (err) {
        // telemetry-exempt: settings store already records the reset to defaults
        appLog(NS, 'error', 'Could not back up unreadable Scribe inactivity waits file', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    },
  },
);

export function createInactivityWaitStorage(): InactivityWaitStorage {
  let current = inactivityWaitStore.get();
  return {
    load: () => {
      current = inactivityWaitStore.get();
      return current;
    },
    save: (state) => {
      current = state;
      inactivityWaitStore.save(current).catch((err) => {
        // telemetry-exempt: logged; next state change retries save
        appLog(NS, 'warn', 'Failed to save Scribe inactivity waits to disk', {
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      });
    },
    flush: () => inactivityWaitStore.save(current),
  };
}

interface SnapshotAgentEntry {
  id: string;
  status?: string;
  name?: string;
}

function parseSnapshotAgent(raw: unknown): SnapshotAgentEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id) return null;
  return {
    id: obj.id,
    ...(typeof obj.status === 'string' ? { status: obj.status } : {}),
    ...(typeof obj.name === 'string' ? { name: obj.name } : {}),
  };
}

const projectIdByPathCache = new Map<string, string>();
let projectCacheSubscribed = false;

function refreshProjectIdCache(): void {
  try {
    if (typeof projectStore.list !== 'function') return;
    if (!projectCacheSubscribed && typeof projectStore.onProjectsChanged === 'function') {
      projectCacheSubscribed = true;
      projectStore.onProjectsChanged(() => {
        refreshProjectIdCache();
      });
    }
    void projectStore.list().then((projects) => {
      projectIdByPathCache.clear();
      for (const project of projects) {
        const key = typeof projectStore.projectPathKey === 'function'
          ? projectStore.projectPathKey(project.path)
          : path.resolve(project.path);
        projectIdByPathCache.set(key, project.id);
      }
    }).catch(() => {
      // telemetry-exempt: optional project lookup cache refresh
    });
  } catch {
    // telemetry-exempt: optional project lookup fallback
  }
}

function defaultProjectIdForPath(projectPath: string | undefined): string | null {
  if (!projectPath) return null;
  if (!projectCacheSubscribed) refreshProjectIdCache();
  try {
    const key = typeof projectStore.projectPathKey === 'function'
      ? projectStore.projectPathKey(projectPath)
      : path.resolve(projectPath);
    return projectIdByPathCache.get(key) ?? null;
  } catch {
    // telemetry-exempt: optional project lookup fallback
    return null;
  }
}

function defaultListAwakeTargets(): AwakeTargetInfo[] {
  const out: AwakeTargetInfo[] = [];
  const localMachine = normalizeMachineId(getIdentity()?.fingerprint, 'local');
  try {
    for (const [agentId, reg] of agentRegistry.getAllRegistrations()) {
      const info = knownAgent(agentId);
      out.push({
        agentId,
        machineId: localMachine,
        remote: false,
        projectId: defaultProjectIdForPath(reg.projectPath),
        name: info?.name ?? null,
      });
    }
  } catch {
    // telemetry-exempt: registry unavailable in isolated environments
  }
  try {
    if (typeof getSatellites === 'function') {
      for (const sat of getSatellites()) {
        if (sat.state !== 'connected' || !sat.snapshot) continue;
        const machineId = normalizeMachineId(sat.fingerprint);
        for (const [projectId, rawAgents] of Object.entries(sat.snapshot.agents ?? {})) {
          if (!Array.isArray(rawAgents)) continue;
          for (const raw of rawAgents) {
            const agent = parseSnapshotAgent(raw);
            if (!agent || (agent.status !== 'running' && agent.status !== 'starting')) continue;
            out.push({
              agentId: agent.id,
              machineId,
              remote: true,
              projectId,
              name: agent.name ?? null,
            });
          }
        }
      }
    }
  } catch {
    // telemetry-exempt: annex satellites unavailable
  }
  return out;
}

function defaultIsRemoteAgentRunning(machineId: string, agentId: string): boolean | undefined {
  try {
    if (typeof getSatellite !== 'function') return undefined;
    const sat = getSatellite(machineId);
    if (!sat || sat.state !== 'connected' || !sat.snapshot) return undefined;
    for (const rawAgents of Object.values(sat.snapshot.agents ?? {})) {
      if (!Array.isArray(rawAgents)) continue;
      for (const raw of rawAgents) {
        const agent = parseSnapshotAgent(raw);
        if (agent && agent.id === agentId) {
          return agent.status === 'running' || agent.status === 'starting';
        }
      }
    }
    return false;
  } catch {
    // telemetry-exempt: satellite lookup unavailable
    return undefined;
  }
}

function defaultIsRemoteHostOnline(machineId: string): boolean | undefined {
  try {
    if (typeof canReachMachine === 'function') {
      return canReachMachine(machineId);
    }
  } catch {
    // telemetry-exempt: reachability check unavailable
  }
  return undefined;
}

function defaultHasLocalPendingInteraction(agentId: string, reason: 'question' | 'permission'): boolean | undefined {
  try {
    const runtime = getAgentRuntime(agentId);
    if (!runtime || typeof runtime.getPendingSnapshot !== 'function') return undefined;
    const snap = runtime.getPendingSnapshot();
    return reason === 'question'
      ? snap.pendingQuestionIds.length > 0
      : snap.pendingPermissionIds.length > 0;
  } catch {
    // telemetry-exempt: runtime snapshot unavailable
    return undefined;
  }
}

function defaultIsLocalMessageStillQueued(agentId: string, messageId: string): boolean | undefined {
  try {
    const runtime = getAgentRuntime(agentId);
    if (!runtime || typeof runtime.getPendingSnapshot !== 'function') return undefined;
    const snap = runtime.getPendingSnapshot();
    return snap.queuedMessages.some((m) => m.messageId === messageId);
  } catch {
    // telemetry-exempt: runtime snapshot unavailable
    return undefined;
  }
}

function defaultAgentName(agentId: string, machineId?: string): string | null {
  try {
    const localMachine = normalizeMachineId(getIdentity()?.fingerprint, 'local');
    const norm = normalizeMachineId(machineId, localMachine);
    if (norm === 'local' || norm === localMachine) {
      return knownAgent(agentId)?.name ?? null;
    }
    if (typeof getSatellite === 'function') {
      const sat = getSatellite(norm);
      for (const rawAgents of Object.values(sat?.snapshot?.agents ?? {})) {
        if (!Array.isArray(rawAgents)) continue;
        for (const raw of rawAgents) {
          const found = parseSnapshotAgent(raw);
          if (found?.id === agentId && found.name) return found.name;
        }
      }
    }
  } catch {
    // telemetry-exempt: name lookup is best-effort
  }
  return null;
}

async function defaultDeliverToDispatcherController(
  input: InactivityAlertDeliveryInput,
): Promise<{ delivered: boolean; woke?: boolean }> {
  if (!isDispatcherEnabled()) return { delivered: false };
  const dispatcherId = getDispatcherAgentId();
  if (!dispatcherId) return { delivered: false };
  const inboxId = dispatcherInboxId(dispatcherId);
  noteDispatcherBackgroundWork(inboxId);
  const req: DispatcherDeliveryRequest = {
    senderId: inboxId,
    targetId: inboxId,
    targetName: dispatcherDisplayName(),
    text: input.text,
    routed: [{ fromClubhouse: true, text: input.text }],
    taskId: input.alert.alertId,
    submit: true,
    toolName: 'scribe_inactivity_alert',
    args: {
      alertKind: input.alert.alertKind,
      ruleId: input.alert.ruleId,
      targetAgentId: input.alert.target.agentId,
      machineId: input.alert.target.machineId,
      elapsedQuietMs: input.alert.elapsedQuietMs,
    },
    fromAction: true,
    messageOptions: { delivery: 'queued' },
  };
  try {
    const delivery = await deliverToDispatcher(req);
    if (!delivery.delivered) {
      clearDispatcherBackgroundWork(inboxId);
      appLog(NS, 'warn', 'Scribe inactivity alert was not delivered to Dispatcher', {
        meta: { alertKind: input.alert.alertKind, ruleId: input.alert.ruleId },
      });
      return { delivered: false };
    }
    appLog(NS, 'info', 'Delivered Scribe inactivity alert to Dispatcher', {
      meta: {
        alertKind: input.alert.alertKind,
        ruleId: input.alert.ruleId,
        woke: delivery.woke,
      },
    });
    return { delivered: true, woke: delivery.woke };
  } catch (err) {
    clearDispatcherBackgroundWork(inboxId);
    // telemetry-exempt: logged; delivery errors must not crash host engine
    appLog(NS, 'warn', 'Error delivering Scribe inactivity alert to Dispatcher', {
      meta: {
        alertKind: input.alert.alertKind,
        ruleId: input.alert.ruleId,
        error: err instanceof Error ? err.name : 'unknown',
      },
    });
    return { delivered: false };
  }
}

export function createDefaultInactivityEngineDeps(): ScribeInactivityEngineDeps {
  return {
    clock: {
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    storage: createInactivityWaitStorage(),
    collector: getScribeEventCollector(),
    localMachineId: () => {
      try {
        return getIdentity()?.fingerprint?.toLowerCase() ?? 'local';
      } catch {
        // telemetry-exempt: identity optional before init
        return 'local';
      }
    },
    onAppEvent,
    onChatEvent,
    listAwakeTargets: defaultListAwakeTargets,
    isLocalAgentRunning: (agentId) => {
      try {
        return agentRegistry.get(agentId) !== undefined;
      } catch {
        // telemetry-exempt: registry unavailable
        return false;
      }
    },
    isRemoteAgentRunning: defaultIsRemoteAgentRunning,
    isRemoteHostOnline: defaultIsRemoteHostOnline,
    hasLocalPendingInteraction: defaultHasLocalPendingInteraction,
    isLocalMessageStillQueued: defaultIsLocalMessageStillQueued,
    agentName: defaultAgentName,
    deliverToDispatcherController: defaultDeliverToDispatcherController,
  };
}

// ── Default Main-Process Singleton ───────────────────────────────────────────

let singleton: ScribeInactivityEngine | null = null;

export function getScribeInactivityEngine(): ScribeInactivityEngine {
  if (!singleton) {
    singleton = new ScribeInactivityEngine(createDefaultInactivityEngineDeps());
  }
  return singleton;
}

export function startScribeInactivityEngine(): () => void {
  const engine = getScribeInactivityEngine();
  engine.start();
  return () => {
    engine.stop();
  };
}

export function registerScribeInactivityRule(rule: ScribeInactivityRule): () => void {
  const engine = getScribeInactivityEngine();
  engine.start();
  return engine.registerRule(rule);
}

export function registerScribeInactivityAlerts(
  scribeId: string,
  defaultTargets: readonly ScribeTarget[],
  alerts: readonly ScribeInactivityAlert[],
  label?: string,
): () => void {
  const engine = getScribeInactivityEngine();
  engine.start();
  return engine.registerScribeAlerts(scribeId, defaultTargets, alerts, label);
}

export function unregisterScribeInactivityRule(ruleId: string): boolean {
  return singleton ? singleton.unregisterRule(ruleId) : false;
}

export function unregisterScribeInactivityRulesForScribe(scribeId: string): number {
  return singleton ? singleton.unregisterScribeRules(scribeId) : 0;
}

export function listScribeInactivityRules(): ScribeInactivityRule[] {
  return singleton ? singleton.listRules() : [];
}

export function listPersistedScribeInactivityWaits(): PersistedInactivityWait[] {
  return singleton ? singleton.listWaits() : [];
}

export function listScribeOfflineMachines(): Record<string, OfflineMachineRecord> {
  return singleton ? singleton.listOfflineMachines() : {};
}

/** Called from Electron `powerMonitor.on('resume')` in `src/main/index.ts`. No-op if idle. */
export function notifyScribeInactivityResume(): void {
  if (!singleton || !singleton.hasActiveRules()) return;
  singleton.reconcileAfterWake('power_resume');
}

export function _resetScribeInactivityEngineForTesting(): void {
  singleton?.stop();
  singleton = null;
}
