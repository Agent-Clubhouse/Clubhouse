/**
 * Scribe host event collector and pre-sleep/pre-dispose helper snapshots (#4752 PR 1).
 *
 * Deterministic main-process collector (no model calls, no new grants, no secrets):
 * - Zero-overhead conditional collection: attaches listeners only while at least one
 *   scribe or inactivity rule target set is registered. When nothing is registered,
 *   performs zero polling, holds zero bus listeners, and writes zero events.
 * - Subscribes to app-event-bus events for covered targets and normalizes them with
 *   authoritative host-stamped metadata (provider, model, canonicalModelId, effort,
 *   contextWindow, routingMode, routingReason, usage via RunUsageTracker with absent
 *   figures as null — never 0 — plus agentId, parentAgentId, projectId, machineId).
 * - Never trusts self-reported model metadata from agent text or tool output.
 * - Keeps collected events in a bounded in-memory FIFO ring buffer with monotonic
 *   sequence cursors for later slices (#4753 inactivity alerts, #4754 storage, #4755 loop).
 * - Captures bounded, scrubbed pre-sleep and pre-dispose helper snapshots (before
 *   worktree removal in disposeHelper), reusing pending-interaction-summary scrubbers.
 */

import * as path from 'path';
import { parseAgentAddress } from '../../../shared/agent-address';
import type { GrantCallTarget } from '../../../shared/agent-grants';
import type { ChatEvent, SessionEndReason } from '../../../shared/chat';
import type { ChatDriverId } from '../../../shared/chat/capabilities';
import type { HelperRoutingMode, HelperRoutingReason } from '../../../shared/helper-routing';
import type { UsageCompleteness, UsageDedup, UsageScope, UsageSource } from '../../../shared/telemetry/helper-usage-contract';
import type { AgentSleepInfo, DurableAgentConfig, HelperDisposeChecks, HelperHandoffHow, QuickAgentOwner, TurnOutcome } from '../../../shared/types';
import { RunUsageTracker, type UsageSample } from '../../telemetry/helper-usage-accounting';
import * as helperDecisionLedger from '../../telemetry/helper-decision-ledger';
import type { LedgerEntry } from '../../telemetry/helper-decision-ledger';
import * as agentConfig from '../agent-config';
import { agentRegistry, type AgentRuntime as RegistryRuntime } from '../agent-registry';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { chatEventsToText } from '../agent-runtime/chat-text';
import { readChatTranscript, transcriptExists } from '../agent-runtime/chat-transcript';
import {
  scrubInteractionText,
  scrubStructuredDetail,
  type PendingPermissionSummary,
  type PendingQuestionSummary,
} from '../agent-runtime/pending-interaction-summary';
import { getIdentity } from '../annex-identity';
import { onAppEvent, type AppEvent, type TurnVia } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import * as grantCheck from '../clubhouse-mcp/grant-check';
import { isMcpCallerScribe } from '../clubhouse-mcp/mcp-call-gate';
import type { McpToolResult } from '../clubhouse-mcp/types';
import * as projectStore from '../project-store';
import { isTrackedScribePassHelper } from './scribe-helper-tracker';
import {
  normalizeAnnexDeliveryState,
  normalizeLocalQueueState,
  onAnnexDeliveryTransition,
  onLocalQueueTransition,
  type AnnexDeliveryTransition,
  type LocalQueueTransition,
  type ScribeQueueObservationState,
} from './queue-telemetry';
import {
  createDefaultRemoteObserverDeps,
  ScribeRemoteObserver,
  type RemoteObservedEvent,
  type ScribeRemoteObserverDeps,
} from './remote-observer';

export { SCRIBE_QUEUE_STATES, type ScribeQueueObservationState } from './queue-telemetry';
export type { RemoteObservedEvent, ScribeRemoteObserverDeps } from './remote-observer';

// ── Bounds ───────────────────────────────────────────────────────────────────

export const DEFAULT_RING_CAPACITY = 1000;
export const MAX_RING_CAPACITY = 10_000;
export const MAX_REGISTRATIONS = 100;
export const MAX_TARGETS_PER_REGISTRATION = 64;
export const MAX_ID_CHARS = 200;
export const MAX_NAME_CHARS = 200;
export const MAX_ERROR_CHARS = 1000;
export const MAX_HANDOFF_NOTE_CHARS = 1000;
export const MAX_TRANSCRIPT_TAIL_LINES = 40;
export const MAX_TRANSCRIPT_LINE_CHARS = 500;
export const MAX_TRANSCRIPT_TOTAL_CHARS = 8000;
export const MAX_TRANSCRIPT_READ_EVENTS = 160;
export const DEFAULT_READ_LIMIT = 100;
export const MAX_READ_LIMIT = 500;
export const MAX_MATCHED_REGISTRATIONS = 64;

const MAX_REMEMBERED_AGENTS = 500;
const MAX_PENDING_SLEEP_ENTRIES = 500;
const PRE_SCRUB_SLACK = 256;
const TRUNCATED_SUFFIX = '…[truncated]';

// ── Public Contract Types ────────────────────────────────────────────────────

export type ScribeTarget =
  | { kind: 'all_readable'; machineId?: string }
  | { kind: 'agent'; agentId: string; machineId?: string }
  | { kind: 'project'; projectId: string; machineId?: string }
  | { kind: 'machine'; machineId: string };

export type ScribeRegistrationKind = 'scribe' | 'inactivity_rule';

export interface ScribeTargetRegistration {
  readonly id: string;
  readonly kind: ScribeRegistrationKind;
  readonly targets: readonly ScribeTarget[];
}

export interface ScribeContextWindowMetadata {
  choice: string | null;
  usableTokens: number | null;
  compactAtTokens: number | null;
  usedTokens: number | null;
}

export interface ScribeHostMetadata {
  provider: string | null;
  model: string | null;
  canonicalModelId: string | null;
  effort: string | null;
  contextWindow: ScribeContextWindowMetadata;
  routingMode: HelperRoutingMode | null;
  routingReason: HelperRoutingReason | null;
}

export interface ScribeUsageFigures {
  input: number | null;
  cachedInput: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoning: number | null;
  source: UsageSource | null;
  dedup: UsageDedup | null;
  scope: UsageScope | null;
  completeness: UsageCompleteness | null;
  durationMs: number | null;
}

export type HelperSnapshotReason = 'sleep' | 'dispose' | 'exit' | 'error';

export interface ScribeHelperDisposeChecks {
  dirty: number | null;
  unpushed: number | null;
  unmerged: number | null;
  error: string | null;
}

export interface ScribeHelperHandoffSummary {
  how: HelperHandoffHow;
  note: string;
  noteTruncated?: true;
  at: string | null;
}

export interface ScribeEventBase {
  seq: number;
  ts: number;
  agentId: string;
  parentAgentId: string | null;
  projectId: string | null;
  machineId: string;
  metadata: ScribeHostMetadata;
  matchedRegistrationIds: string[];
}

export type ScribeHelperSnapshotEvent = ScribeEventBase & {
  type: 'helper.snapshot';
  reason: HelperSnapshotReason;
  name: string | null;
  runtime: RegistryRuntime | null;
  durationMs: number | null;
  usage: ScribeUsageFigures;
  disposeChecks: ScribeHelperDisposeChecks;
  handoff: ScribeHelperHandoffSummary | null;
  transcriptTail: string[];
  transcriptUnavailable: boolean;
  transcriptTruncated?: true;
};

export type ScribeTurnEndedEvent = ScribeEventBase & {
  type: 'turn.ended';
  via: TurnVia;
  outcome: TurnOutcome;
  usage: ScribeUsageFigures;
};

export type ScribeHelperFinishedEvent = ScribeEventBase & {
  type: 'helper.finished';
  usage: ScribeUsageFigures;
};

export type ScribeMessageQueueEvent = ScribeEventBase & {
  type: 'message.queue';
  transport: 'local_chat' | 'annex';
  state: ScribeQueueObservationState;
  messageId: string;
  senderAgentId: string | null;
  source: string | null;
  queuedAt: number | null;
  waitedMs: number | null;
  queueDepth: number | null;
  messageCount: number | null;
  attempts: number | null;
  reason: string | null;
  usage: null;
};

export type ScribeGitEvent = Omit<ScribeEventBase, 'agentId'> & {
  agentId: string | null;
  usage: null;
} & (
  | { type: 'git.commit'; branch: string }
  | { type: 'git.branch_switched'; branch: string; previousBranch: string | null }
  | { type: 'git.remote_updated'; branch: string; remote: string }
);

export type ScribeDeviceEvent = Omit<ScribeEventBase, 'agentId'> & {
  agentId: null;
  type: 'device.online' | 'device.offline';
  deviceName: string;
  deviceKind: 'computer' | 'phone';
  usage: null;
};

export type ScribeGroupProjectEvent = Omit<ScribeEventBase, 'agentId'> & {
  agentId: string | null;
  groupProjectId: string;
  usage: null;
} & (
  | { type: 'group_project.message_posted'; topic: string }
  | { type: 'group_project.member_joined' | 'group_project.member_left'; memberAddress: string }
);

export type ScribeCollectedEvent =
  | (ScribeEventBase & { type: 'agent.awake'; usage: null })
  | (ScribeEventBase & { type: 'agent.asleep'; exitCode: number | null; sleepReason: AgentSleepInfo['reason'] | null; usage: ScribeUsageFigures | null })
  | (ScribeEventBase & { type: 'agent.created'; name: string | null; usage: null })
  | (ScribeEventBase & { type: 'agent.deleted'; name: string | null; usage: null })
  | (ScribeEventBase & { type: 'turn.started'; via: TurnVia; continuation?: true; prompt?: true; usage: null })
  | ScribeTurnEndedEvent
  | (ScribeEventBase & {
      type: 'agent.waiting';
      via: TurnVia;
      reason: 'permission' | 'question';
      pendingQuestion: PendingQuestionSummary | null;
      pendingPermission: PendingPermissionSummary | null;
      usage: null;
    })
  | (ScribeEventBase & { type: 'agent.error'; via: TurnVia; message: string; messageTruncated?: true; usage: null })
  | (ScribeEventBase & { type: 'agent.compacted'; usage: null })
  | (ScribeEventBase & {
      type: 'agent.quick_finished';
      name: string;
      owner: QuickAgentOwner;
      durationMs: number | null;
      outcome: 'completed' | 'failed' | 'cancelled';
      usage: ScribeUsageFigures;
    })
  | ScribeHelperFinishedEvent
  | ScribeHelperSnapshotEvent
  | ScribeMessageQueueEvent
  | ScribeGitEvent
  | ScribeDeviceEvent
  | ScribeGroupProjectEvent;

export type ScribeCollectedEventType = ScribeCollectedEvent['type'];

export interface ReadScribeEventsOptions {
  afterSeq?: number;
  registrationId?: string;
  agentId?: string;
  projectId?: string;
  types?: readonly ScribeCollectedEventType[];
  limit?: number;
}

export interface ReadScribeEventsResult {
  events: ScribeCollectedEvent[];
  cursor: number;
  latestSeq: number;
  oldestSeq: number | null;
  hasMore: boolean;
  gapDetected: boolean;
}

export interface ScribeCollectorOptions {
  ringCapacity?: number;
  remotePollIntervalMs?: number;
}

export interface ScribeCollectorDeps {
  now(): number;
  machineId(): string;
  onAppEvent(listener: (event: AppEvent) => void): () => void;
  onChatEvent(listener: (event: ChatEvent) => void): () => void;
  onProjectsChanged(listener: () => void): () => void;
  listProjects(): Promise<Array<{ id: string; path: string }>>;
  projectPathKey(projectPath: string): string;
  knownAgent(agentId: string): { projectPath: string; name?: string; parentAgentId?: string; quick?: boolean; scribe?: true } | undefined;
  /** True when `agentId` is any observe-only Scribe pass helper (excluded from collection to prevent self-wake loops). */
  isScribeAgent?: (agentId: string) => boolean;
  getRegistration(agentId: string): { projectPath: string; orchestrator: string; runtime: RegistryRuntime } | undefined;
  registeredAt(agentId: string): number | null;
  peekDurableConfig(projectPath: string, agentId: string): Readonly<DurableAgentConfig> | null;
  getLedgerEntry(agentId: string): LedgerEntry | undefined;
  getChatDriver(agentId: string): ChatDriverId | undefined;
  getDisposeChecks(projectPath: string, agentId: string): Promise<HelperDisposeChecks>;
  transcriptExists(agentId: string): boolean;
  readChatTranscriptTail(agentId: string, tail: number): Promise<ChatEvent[]>;
  remoteObserverDeps?: ScribeRemoteObserverDeps;
}

// ── Internal State Types ─────────────────────────────────────────────────────

interface ChatSessionTracker {
  sessionId: string;
  driver: ChatDriverId;
  provider: string | null;
  model: string | null;
  modelFromLive: boolean;
  effort: string | null;
  effortFromLive: boolean;
  contextChoice: string | null;
  contextEffectiveTokens: number | null;
  contextCompactAtTokens: number | null;
  contextUsageUsed: number | null;
  contextUsageSize: number | null;
  tracker: RunUsageTracker;
  lastTurnUsage: ScribeUsageFigures | null;
  lastTurnUsageAt: number | null;
  lastTurnUsageConsumed: boolean;
}

interface RememberedAgentState {
  projectPath: string | null;
  parentAgentId: string | null;
  name: string | null;
  runtime: RegistryRuntime | null;
  startedAt: number | null;
  metadata: ScribeHostMetadata;
  finalUsage: ScribeUsageFigures | null;
  sessionEndReason: SessionEndReason | null;
  scribe?: true;
}

interface PendingSleepRecord {
  projectPath: string;
  info: AgentSleepInfo;
  recordedAt: number;
}

// ── Helpers: Bounding, Scrubbing, Normalization ──────────────────────────────

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function boundPlainString(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

function scrubAndBound(
  input: string,
  maxChars: number,
  scrubber: (text: string) => string,
): { text: string; truncated: boolean } {
  if (!input) return { text: '', truncated: false };
  const preCutLimit = Math.max(maxChars * 2, maxChars + PRE_SCRUB_SLACK);
  const preTruncated = input.length > preCutLimit;
  let slice = preTruncated ? input.slice(0, preCutLimit) : input;
  if (preTruncated && slice.length > 0) {
    const lastCode = slice.charCodeAt(slice.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) slice = slice.slice(0, -1);
  }
  const scrubbed = scrubber(slice);
  if (scrubbed.length > maxChars) {
    return { text: `${scrubbed.slice(0, maxChars)}${TRUNCATED_SUFFIX}`, truncated: true };
  }
  if (preTruncated) {
    return { text: `${scrubbed}${TRUNCATED_SUFFIX}`, truncated: true };
  }
  return { text: scrubbed, truncated: false };
}

function nonEmptyOrNull(value: unknown, maxChars = MAX_ID_CHARS): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

function finiteNonNegativeOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function finiteIntegerOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function emptyUsage(durationMs: number | null = null): ScribeUsageFigures {
  return {
    input: null,
    cachedInput: null,
    cacheWrite: null,
    output: null,
    reasoning: null,
    source: null,
    dedup: null,
    scope: null,
    completeness: 'none',
    durationMs,
  };
}

function usageFromSample(sample: UsageSample): ScribeUsageFigures {
  return {
    input: sample.figures.input ?? null,
    cachedInput: sample.figures.cachedInput ?? null,
    cacheWrite: sample.figures.cacheWrite ?? null,
    output: sample.figures.output ?? null,
    reasoning: sample.figures.reasoning ?? null,
    source: sample.source,
    dedup: sample.dedup,
    scope: sample.scope,
    completeness: sample.completeness,
    durationMs: finiteNonNegativeOrNull(sample.durationMs),
  };
}

function cloneUsage(usage: ScribeUsageFigures): ScribeUsageFigures {
  return { ...usage };
}

function cloneMetadata(meta: ScribeHostMetadata): ScribeHostMetadata {
  return {
    ...meta,
    contextWindow: { ...meta.contextWindow },
  };
}

function normalizeMachineId(raw: string | null | undefined): string {
  const cleaned = nonEmptyOrNull(raw, MAX_ID_CHARS);
  return cleaned ? cleaned.toLowerCase() : 'local';
}

function normalizeTarget(raw: ScribeTarget): ScribeTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const machineId = raw.machineId ? normalizeMachineId(raw.machineId) : undefined;
  switch (raw.kind) {
    case 'all_readable':
      return machineId ? { kind: 'all_readable', machineId } : { kind: 'all_readable' };
    case 'machine': {
      const id = nonEmptyOrNull(raw.machineId, MAX_ID_CHARS);
      return id ? { kind: 'machine', machineId: id.toLowerCase() } : null;
    }
    case 'agent': {
      const agentId = nonEmptyOrNull(raw.agentId, MAX_ID_CHARS);
      if (!agentId) return null;
      return machineId ? { kind: 'agent', agentId, machineId } : { kind: 'agent', agentId };
    }
    case 'project': {
      const projectId = nonEmptyOrNull(raw.projectId, MAX_ID_CHARS);
      if (!projectId) return null;
      return machineId ? { kind: 'project', projectId, machineId } : { kind: 'project', projectId };
    }
    default:
      return null;
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function sleepReasonToSnapshotReason(
  sleepInfo: AgentSleepInfo | undefined,
  sessionEndReason: SessionEndReason | null,
  exitCode: number | undefined,
): HelperSnapshotReason {
  if (sleepInfo) {
    switch (sleepInfo.reason) {
      case 'agent':
      case 'user':
      case 'idle':
        return 'sleep';
      case 'crashed':
        return 'error';
      case 'exited':
        return 'exit';
    }
  }
  if (sessionEndReason === 'error') return 'error';
  if (sessionEndReason === 'stopped' || sessionEndReason === 'idle_timeout') return 'sleep';
  if (sessionEndReason === 'process_exit') return exitCode !== undefined && exitCode !== 0 ? 'error' : 'exit';
  if (exitCode !== undefined) return exitCode === 0 ? 'exit' : 'error';
  return 'sleep';
}

function normalizeDisposeChecks(checks: HelperDisposeChecks): ScribeHelperDisposeChecks {
  const err = checks.error ? scrubAndBound(checks.error, MAX_ERROR_CHARS, scrubStructuredDetail).text : null;
  return {
    dirty: finiteIntegerOrNull(checks.dirty),
    unpushed: finiteIntegerOrNull(checks.unpushed),
    unmerged: checks.unmerged === null ? null : finiteIntegerOrNull(checks.unmerged),
    error: err,
  };
}

function normalizeHandoff(handoff: DurableAgentConfig['handoff']): ScribeHelperHandoffSummary | null {
  if (!handoff) return null;
  const boundedNote = scrubAndBound(handoff.note ?? '', MAX_HANDOFF_NOTE_CHARS, scrubInteractionText);
  return {
    how: handoff.how,
    note: boundedNote.text,
    ...(boundedNote.truncated ? { noteTruncated: true as const } : {}),
    at: nonEmptyOrNull(handoff.at, 64),
  };
}

function boundAndScrubTranscriptText(text: string): { lines: string[]; truncated: boolean } {
  if (!text) return { lines: [], truncated: false };
  const rawLines = text.split('\n');
  let truncated = false;
  let kept = rawLines;
  if (rawLines.length > MAX_TRANSCRIPT_TAIL_LINES) {
    kept = rawLines.slice(-MAX_TRANSCRIPT_TAIL_LINES);
    truncated = true;
  }

  const scrubbedLines: string[] = [];
  for (const rawLine of kept) {
    const clean = scrubAndBound(rawLine, MAX_TRANSCRIPT_LINE_CHARS, scrubStructuredDetail);
    if (clean.truncated) truncated = true;
    scrubbedLines.push(clean.text);
  }

  // Enforce total character budget while preserving the most recent tail lines.
  const finalLines: string[] = [];
  let usedChars = 0;
  for (let i = scrubbedLines.length - 1; i >= 0; i--) {
    const line = scrubbedLines[i];
    const sep = finalLines.length > 0 ? 1 : 0;
    if (usedChars + sep + line.length <= MAX_TRANSCRIPT_TOTAL_CHARS) {
      finalLines.unshift(line);
      usedChars += sep + line.length;
    } else {
      truncated = true;
      if (finalLines.length === 0) {
        finalLines.unshift(`${line.slice(0, MAX_TRANSCRIPT_TOTAL_CHARS)}${TRUNCATED_SUFFIX}`);
      }
      break;
    }
  }
  return { lines: finalLines, truncated };
}

// ── Default Production Dependencies ──────────────────────────────────────────

function createDefaultDeps(): ScribeCollectorDeps {
  return {
    now: () => Date.now(),
    machineId: () => {
      try {
        return normalizeMachineId(getIdentity()?.fingerprint);
      } catch {
        // telemetry-exempt: fall back to 'local' when Annex identity is unavailable
        return 'local';
      }
    },
    onAppEvent,
    onChatEvent,
    onProjectsChanged: (listener) => {
      try {
        return typeof projectStore.onProjectsChanged === 'function' ? projectStore.onProjectsChanged(listener) : () => {};
      } catch {
        // telemetry-exempt: partial mocks or unavailable project store fall back to no-op
        return () => {};
      }
    },
    listProjects: async () => {
      try {
        const list = typeof projectStore.list === 'function' ? await projectStore.list() : [];
        return Array.isArray(list) ? list.map((p) => ({ id: p.id, path: p.path })) : [];
      } catch {
        // telemetry-exempt: unavailable project store leaves projectId null
        return [];
      }
    },
    projectPathKey: (p) => {
      try {
        return typeof projectStore.projectPathKey === 'function' ? projectStore.projectPathKey(p) : path.resolve(p);
      } catch {
        // telemetry-exempt: partial mocks fall back to path.resolve
        return path.resolve(p);
      }
    },
    knownAgent,
    isScribeAgent: (id) => {
      if (isTrackedScribePassHelper(id)) return true;
      try {
        if (isMcpCallerScribe(id)) return true;
      } catch {
        // telemetry-exempt: partial mocks of mcp-call-gate fall back to config checks
      }
      if (knownAgent(id)?.scribe === true) return true;
      try {
        const reg = typeof agentRegistry.get === 'function' ? agentRegistry.get(id) : undefined;
        if (reg?.projectPath && typeof agentConfig.peekCachedDurableConfig === 'function') {
          if (agentConfig.peekCachedDurableConfig(reg.projectPath, id)?.scribe === true) return true;
        }
      } catch {
        // telemetry-exempt: partial mocks fall back to false
      }
      return false;
    },
    getRegistration: (id) => {
      try {
        const reg = typeof agentRegistry.get === 'function' ? agentRegistry.get(id) : undefined;
        return reg ? { projectPath: reg.projectPath, orchestrator: reg.orchestrator, runtime: reg.runtime } : undefined;
      } catch {
        // telemetry-exempt: partial mocks of agent-registry return undefined
        return undefined;
      }
    },
    registeredAt: (id) => {
      try {
        return typeof agentRegistry.registeredAt === 'function' ? agentRegistry.registeredAt(id) : null;
      } catch {
        // telemetry-exempt: partial mocks of agent-registry return null
        return null;
      }
    },
    peekDurableConfig: (projectPath, id) => {
      try {
        return typeof agentConfig.peekCachedDurableConfig === 'function'
          ? agentConfig.peekCachedDurableConfig(projectPath, id)
          : null;
      } catch {
        // telemetry-exempt: partial mocks of agent-config return null
        return null;
      }
    },
    getLedgerEntry: (id) => {
      try {
        return typeof helperDecisionLedger.getEntry === 'function' ? helperDecisionLedger.getEntry(id) : undefined;
      } catch {
        // telemetry-exempt: partial mocks of helper-decision-ledger return undefined
        return undefined;
      }
    },
    getChatDriver: (id) => {
      const runtime = getAgentRuntime(id);
      if (runtime?.kind === 'chat' && 'getProviderReport' in runtime && typeof runtime.getProviderReport === 'function') {
        return runtime.getProviderReport().driver;
      }
      return undefined;
    },
    getDisposeChecks: (projectPath, id) => agentConfig.getDisposeChecks(projectPath, id),
    transcriptExists,
    readChatTranscriptTail: (id, tail) => readChatTranscript(id, { tail }),
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ScribeCollectedEventInput = DistributiveOmit<ScribeCollectedEvent, 'seq'>;

// ── Collector Implementation ─────────────────────────────────────────────────

export class ScribeEventCollector {
  private readonly deps: ScribeCollectorDeps;
  private readonly ringCapacity: number;

  private readonly registrations = new Map<string, ScribeTargetRegistration>();
  private readonly ring: ScribeCollectedEvent[] = [];
  private seq = 0;

  private readonly eventListeners = new Set<(event: ScribeCollectedEvent) => void>();
  private readonly chatSessions = new Map<string, ChatSessionTracker>();
  private readonly rememberedAgents = new Map<string, RememberedAgentState>();
  private readonly pendingSleepInfo = new Map<string, PendingSleepRecord>();
  private readonly pendingChatTurnEnds = new Map<string, Array<ScribeTurnEndedEvent | ScribeHelperFinishedEvent>>();
  private readonly pendingSnapshots = new Set<Promise<void>>();

  private projectIds = new Map<string, string>();
  private projectsRefreshPromise: Promise<void> | null = null;
  private projectsLoaded = false;

  private stopListening: (() => void) | null = null;
  private readonly remoteObserver: ScribeRemoteObserver;

  constructor(deps: ScribeCollectorDeps = createDefaultDeps(), options: ScribeCollectorOptions = {}) {
    this.deps = deps;
    this.ringCapacity = clampInt(options.ringCapacity, DEFAULT_RING_CAPACITY, 1, MAX_RING_CAPACITY);
    const remoteDeps = deps.remoteObserverDeps ?? createDefaultRemoteObserverDeps(() => this.currentMachineId());
    this.remoteObserver = new ScribeRemoteObserver(
      remoteDeps,
      (event) => this.ingestRemoteObservedEvent(event),
      { pollIntervalMs: options.remotePollIntervalMs },
    );
  }

  // ── Registration API ───────────────────────────────────────────────────────

  registerTargets(
    id: string,
    targets: readonly ScribeTarget[],
    kind: ScribeRegistrationKind = 'scribe',
  ): () => void {
    const cleanId = boundPlainString(id, MAX_ID_CHARS);
    if (!cleanId) return () => {};

    const normalized: ScribeTarget[] = [];
    for (const raw of targets) {
      if (normalized.length >= MAX_TARGETS_PER_REGISTRATION) break;
      const target = normalizeTarget(raw);
      if (target) normalized.push(target);
    }

    if (normalized.length === 0) {
      this.unregisterTargets(cleanId);
      return () => {};
    }

    if (!this.registrations.has(cleanId) && this.registrations.size >= MAX_REGISTRATIONS) {
      // Drop the oldest registration to keep active set strictly bounded.
      const oldest = this.registrations.keys().next().value;
      if (oldest !== undefined) this.registrations.delete(oldest);
    }

    this.registrations.set(cleanId, {
      id: cleanId,
      kind,
      targets: Object.freeze(normalized),
    });
    this.ensureListening();
    this.remoteObserver.syncTargets([...this.registrations.values()]);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.unregisterTargets(cleanId);
    };
  }

  unregisterTargets(id: string): boolean {
    const cleanId = boundPlainString(id, MAX_ID_CHARS);
    const removed = this.registrations.delete(cleanId);
    this.remoteObserver.syncTargets([...this.registrations.values()]);
    if (this.registrations.size === 0) {
      this.teardownListening();
    }
    return removed;
  }

  hasActiveRegistrations(): boolean {
    return this.registrations.size > 0;
  }

  listRegistrations(): ScribeTargetRegistration[] {
    return [...this.registrations.values()].map((r) => ({
      id: r.id,
      kind: r.kind,
      targets: [...r.targets],
    }));
  }

  // ── Subscription & Read API ────────────────────────────────────────────────

  onCollectedEvent(listener: (event: ScribeCollectedEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  readEvents(options: ReadScribeEventsOptions = {}): ReadScribeEventsResult {
    const afterSeq = typeof options.afterSeq === 'number' && Number.isFinite(options.afterSeq) && options.afterSeq > 0
      ? Math.floor(options.afterSeq)
      : 0;
    const limit = clampInt(options.limit, DEFAULT_READ_LIMIT, 1, MAX_READ_LIMIT);
    const typeSet = options.types?.length ? new Set(options.types) : null;
    const oldestSeq = this.ring.length > 0 ? this.ring[0].seq : null;
    const latestSeq = this.seq;
    const gapDetected = afterSeq > 0 && oldestSeq !== null && afterSeq < oldestSeq - 1;

    const matched: ScribeCollectedEvent[] = [];
    let hasMore = false;
    for (const event of this.ring) {
      if (event.seq <= afterSeq) continue;
      if (options.registrationId && !event.matchedRegistrationIds.includes(options.registrationId)) continue;
      if (options.agentId && event.agentId !== options.agentId) continue;
      if (options.projectId && event.projectId !== options.projectId) continue;
      if (typeSet && !typeSet.has(event.type)) continue;
      if (matched.length >= limit) {
        hasMore = true;
        break;
      }
      matched.push(event);
    }

    const cursor = matched.length > 0 ? matched[matched.length - 1].seq : afterSeq;
    return {
      events: matched,
      cursor,
      latestSeq,
      oldestSeq,
      hasMore,
      gapDetected,
    };
  }

  clearEvents(): void {
    this.ring.length = 0;
  }

  // ── Sleep & Pre-Dispose Snapshot Hooks ─────────────────────────────────────

  /**
   * Records authoritative sleep metadata right before `agent.asleep` fires.
   * O(1) no-op when no scribe or inactivity rule targets are registered.
   */
  noteAgentSleepInfo(agentId: string, projectPath: string, info: AgentSleepInfo): void {
    if (this.registrations.size === 0) return;
    setBoundedMap(
      this.pendingSleepInfo,
      agentId,
      { projectPath, info, recordedAt: this.deps.now() },
      MAX_PENDING_SLEEP_ENTRIES,
    );
  }

  /**
   * Captures a bounded, scrubbed helper snapshot BEFORE worktree removal in disposeHelper.
   * Performs zero I/O and returns null when no active registration covers the helper.
   */
  async captureHelperSnapshotBeforeDispose(
    projectPath: string,
    agent: Readonly<DurableAgentConfig>,
    checks: HelperDisposeChecks,
  ): Promise<ScribeHelperSnapshotEvent | null> {
    if (this.registrations.size === 0) return null;
    if (agent.scribe === true || this.isScribeHelper(agent.id, agent)) return null;
    try {
      await this.ensureProjectsLoaded();
      const parentAgentId = nonEmptyOrNull(agent.parentAgentId, MAX_ID_CHARS);
      const projectId = this.projectIdForPath(projectPath);
      const machineId = this.currentMachineId();
      const matchedRegistrationIds = this.matchTargets({
        agentId: agent.id,
        parentAgentId,
        projectId,
        machineId,
        includeParentMatch: true,
      });
      if (matchedRegistrationIds.length === 0) return null;

      return await this.buildAndRecordHelperSnapshot({
        agentId: agent.id,
        parentAgentId,
        projectPath,
        projectId,
        machineId,
        reason: 'dispose',
        ts: this.deps.now(),
        matchedRegistrationIds,
        durableConfig: agent,
        precomputedChecks: checks,
      });
    } catch {
      // telemetry-exempt: snapshot capture must never block or fail helper disposal
      return null;
    }
  }

  /** Runs a single bounded read-only remote poll pass for covered connected satellites. */
  async pollRemoteTargetsNow(): Promise<void> {
    await this.remoteObserver.pollNow();
  }

  /**
   * Ingests a normalized remote observation event (from ScribeRemoteObserver or
   * future #3667 machine-qualified remote Action event sources).
   */
  ingestRemoteObservedEvent(event: RemoteObservedEvent): void {
    if (this.registrations.size === 0 || event.matchedRegistrationIds.length === 0) return;
    const base: Omit<ScribeEventBase, 'seq'> = {
      ts: event.ts,
      agentId: boundPlainString(event.agentId, MAX_ID_CHARS),
      parentAgentId: nonEmptyOrNull(event.parentAgentId, MAX_ID_CHARS),
      projectId: nonEmptyOrNull(event.projectId, MAX_ID_CHARS),
      machineId: normalizeMachineId(event.machineId),
      metadata: cloneMetadata(event.metadata),
      matchedRegistrationIds: event.matchedRegistrationIds.slice(0, MAX_MATCHED_REGISTRATIONS),
    };
    switch (event.type) {
      case 'agent.awake':
        this.pushEvent({ ...base, type: 'agent.awake', usage: null });
        return;
      case 'agent.asleep':
        this.pushEvent({
          ...base,
          type: 'agent.asleep',
          exitCode: finiteIntegerOrNull(event.exitCode),
          sleepReason: event.sleepReason ?? null,
          usage: null,
        });
        return;
      case 'agent.created':
        this.pushEvent({ ...base, type: 'agent.created', name: event.name ? scrubAndBound(event.name, MAX_NAME_CHARS, scrubInteractionText).text : null, usage: null });
        return;
      case 'agent.deleted':
        this.pushEvent({ ...base, type: 'agent.deleted', name: event.name ? scrubAndBound(event.name, MAX_NAME_CHARS, scrubInteractionText).text : null, usage: null });
        return;
      case 'turn.started':
        this.pushEvent({ ...base, type: 'turn.started', via: event.via ?? 'chat', usage: null });
        return;
      case 'turn.ended':
        this.pushEvent({ ...base, type: 'turn.ended', via: event.via ?? 'chat', outcome: event.outcome ?? 'completed', usage: emptyUsage() });
        return;
      case 'agent.waiting':
        this.pushEvent({
          ...base,
          type: 'agent.waiting',
          via: event.via ?? 'chat',
          reason: event.reason ?? 'question',
          pendingQuestion: event.pendingQuestion ?? null,
          pendingPermission: event.pendingPermission ?? null,
          usage: null,
        });
        return;
      case 'agent.error': {
        const clean = scrubAndBound(event.message ?? '', MAX_ERROR_CHARS, scrubStructuredDetail);
        this.pushEvent({
          ...base,
          type: 'agent.error',
          via: event.via ?? 'chat',
          message: clean.text,
          ...(clean.truncated ? { messageTruncated: true as const } : {}),
          usage: null,
        });
        return;
      }
    }
  }

  /** Awaits any in-flight async sleep snapshots (primarily for deterministic tests). */
  async flushPendingSnapshots(): Promise<void> {
    while (this.pendingSnapshots.size > 0) {
      await Promise.allSettled([...this.pendingSnapshots]);
    }
  }

  reset(): void {
    this.registrations.clear();
    this.remoteObserver.reset();
    this.teardownListening();
    this.ring.length = 0;
    this.seq = 0;
    this.eventListeners.clear();
    this.projectIds.clear();
    this.projectsLoaded = false;
    this.projectsRefreshPromise = null;
  }

  // ── Conditional Listener Lifecycle ─────────────────────────────────────────

  private ensureListening(): void {
    if (this.stopListening) return;
    void this.refreshProjects();
    const stopProjects = this.deps.onProjectsChanged(() => {
      void this.refreshProjects();
    });
    const stopChat = this.deps.onChatEvent((event) => this.handleChatEvent(event));
    const stopApp = this.deps.onAppEvent((event) => this.handleAppEvent(event));
    const stopLocalQueue = onLocalQueueTransition((transition) => this.handleLocalQueueTransition(transition));
    const stopAnnexDelivery = onAnnexDeliveryTransition((transition) => this.handleAnnexDeliveryTransition(transition));
    this.stopListening = () => {
      stopAnnexDelivery();
      stopLocalQueue();
      stopApp();
      stopChat();
      stopProjects();
    };
  }

  private teardownListening(): void {
    this.stopListening?.();
    this.stopListening = null;
    this.remoteObserver.reset();
    this.chatSessions.clear();
    this.rememberedAgents.clear();
    this.pendingSleepInfo.clear();
    this.pendingChatTurnEnds.clear();
  }

  private refreshProjects(): Promise<void> {
    const task = (async () => {
      try {
        const list = await this.deps.listProjects();
        const next = new Map<string, string>();
        for (const p of list) {
          if (p.path && p.id) next.set(this.deps.projectPathKey(p.path), p.id);
        }
        this.projectIds = next;
        this.projectsLoaded = true;
      } catch {
        // telemetry-exempt: events keep projectId null until the next project list read
      }
    })();
    this.projectsRefreshPromise = task;
    return task;
  }

  private async ensureProjectsLoaded(): Promise<void> {
    if (this.projectsLoaded) return;
    if (this.projectsRefreshPromise) {
      await this.projectsRefreshPromise;
      return;
    }
    await this.refreshProjects();
  }

  private currentMachineId(): string {
    return normalizeMachineId(this.deps.machineId());
  }

  private projectIdForPath(projectPath: string | null | undefined): string | null {
    if (!projectPath) return null;
    return this.projectIds.get(this.deps.projectPathKey(projectPath)) ?? null;
  }

  // ── Scribe Helper Exclusion (Self-Wake Loop Prevention) ────────────────────

  /**
   * Returns true if `agentId` is ANY Scribe pass helper (from any scribe).
   * Scribe pass helpers are excluded from collection so broad `all_readable` or
   * `machine` scribes never collect their own or sibling scribes' helper events.
   */
  private isScribeHelper(agentId: string | null | undefined, durableConfig?: Readonly<DurableAgentConfig> | null): boolean {
    if (!agentId) return false;
    if (durableConfig?.scribe === true) return true;
    if (isTrackedScribePassHelper(agentId)) return true;
    if (this.deps.knownAgent(agentId)?.scribe === true) return true;
    if (this.deps.isScribeAgent?.(agentId) === true) return true;
    if (this.rememberedAgents.get(agentId)?.scribe === true) return true;
    return false;
  }

  // ── Target Matching ────────────────────────────────────────────────────────

  private matchTargets(query: {
    agentId: string;
    parentAgentId: string | null;
    projectId: string | null;
    machineId: string;
    includeParentMatch: boolean;
  }): string[] {
    if (this.registrations.size === 0) return [];
    const matched: string[] = [];
    for (const reg of this.registrations.values()) {
      if (matched.length >= MAX_MATCHED_REGISTRATIONS) break;
      if (reg.targets.some((t) => this.targetMatches(t, query))) {
        matched.push(reg.id);
      }
    }
    return matched;
  }

  private targetMatches(
    target: ScribeTarget,
    query: {
      agentId: string;
      parentAgentId: string | null;
      projectId: string | null;
      machineId: string;
      includeParentMatch: boolean;
    },
  ): boolean {
    if (target.machineId && target.machineId !== query.machineId) return false;
    switch (target.kind) {
      case 'all_readable':
        return true;
      case 'machine':
        return target.machineId === query.machineId;
      case 'agent':
        if (target.agentId === query.agentId) return true;
        return query.includeParentMatch && query.parentAgentId !== null && target.agentId === query.parentAgentId;
      case 'project':
        return query.projectId !== null && target.projectId === query.projectId;
    }
  }

  // ── Authoritative Host Metadata Resolution ─────────────────────────────────

  private resolveIdentity(
    agentId: string,
    hints: { projectPath?: string; parentAgentId?: string; name?: string; durableConfig?: Readonly<DurableAgentConfig> | null } = {},
  ): {
    projectPath: string | null;
    projectId: string | null;
    parentAgentId: string | null;
    name: string | null;
    durableConfig: Readonly<DurableAgentConfig> | null;
  } {
    const known = this.deps.knownAgent(agentId);
    const reg = this.deps.getRegistration(agentId);
    const remembered = this.rememberedAgents.get(agentId);
    const sleepRec = this.pendingSleepInfo.get(agentId);
    const projectPath = hints.projectPath ?? reg?.projectPath ?? known?.projectPath ?? sleepRec?.projectPath ?? remembered?.projectPath ?? null;
    const durableConfig = hints.durableConfig ?? (projectPath ? this.deps.peekDurableConfig(projectPath, agentId) : null);
    const parentAgentId = nonEmptyOrNull(
      hints.parentAgentId ?? durableConfig?.parentAgentId ?? known?.parentAgentId ?? remembered?.parentAgentId,
      MAX_ID_CHARS,
    );
    const rawName = hints.name ?? durableConfig?.name ?? known?.name ?? remembered?.name ?? null;
    const name = rawName ? scrubAndBound(rawName, MAX_NAME_CHARS, scrubInteractionText).text : null;
    const projectId = this.projectIdForPath(projectPath);
    return { projectPath, projectId, parentAgentId, name, durableConfig };
  }

  private resolveHostMetadata(
    agentId: string,
    durableConfig: Readonly<DurableAgentConfig> | null,
  ): ScribeHostMetadata {
    const session = this.chatSessions.get(agentId);
    const reg = this.deps.getRegistration(agentId);
    const ledger = this.deps.getLedgerEntry(agentId);
    const remembered = this.rememberedAgents.get(agentId);
    const routing = durableConfig?.routing;

    const provider = nonEmptyOrNull(
      session?.provider
      ?? reg?.orchestrator
      ?? durableConfig?.orchestrator
      ?? ledger?.provider
      ?? routing?.resolved.provider
      ?? remembered?.metadata.provider,
    );

    const configModel = durableConfig?.model && durableConfig.model !== 'default' ? durableConfig.model : null;
    const model = nonEmptyOrNull(
      (session?.modelFromLive ? session.model : null)
      ?? session?.model
      ?? configModel
      ?? ledger?.model
      ?? routing?.resolved.model
      ?? remembered?.metadata.model,
    );

    const canonicalModelId = nonEmptyOrNull(
      ledger?.calibration?.model ?? remembered?.metadata.canonicalModelId,
    );

    // If a live session changed models without reporting effort, effort stays null rather than carrying stale config.
    const effort = session?.effortFromLive
      ? nonEmptyOrNull(session.effort)
      : nonEmptyOrNull(
          session?.effort
          ?? durableConfig?.effort
          ?? ledger?.effort
          ?? routing?.resolved.effort
          ?? remembered?.metadata.effort,
        );

    const contextWindow: ScribeContextWindowMetadata = {
      choice: nonEmptyOrNull(
        session?.contextChoice
        ?? durableConfig?.contextWindow
        ?? remembered?.metadata.contextWindow.choice,
      ),
      usableTokens: finiteNonNegativeOrNull(
        session?.contextEffectiveTokens
        ?? session?.contextUsageSize
        ?? remembered?.metadata.contextWindow.usableTokens,
      ),
      compactAtTokens: finiteNonNegativeOrNull(
        session?.contextCompactAtTokens
        ?? remembered?.metadata.contextWindow.compactAtTokens,
      ),
      usedTokens: finiteNonNegativeOrNull(
        session?.contextUsageUsed
        ?? remembered?.metadata.contextWindow.usedTokens,
      ),
    };

    const routingMode = routing?.mode ?? ledger?.mode ?? remembered?.metadata.routingMode ?? null;
    const routingReason = routing?.reason ?? remembered?.metadata.routingReason ?? null;

    return {
      provider,
      model,
      canonicalModelId,
      effort,
      contextWindow,
      routingMode,
      routingReason,
    };
  }

  private rememberAgent(
    agentId: string,
    identity: { projectPath: string | null; parentAgentId: string | null; name: string | null },
    metadata: ScribeHostMetadata,
    extras: {
      runtime?: RegistryRuntime | null;
      startedAt?: number | null;
      finalUsage?: ScribeUsageFigures | null;
      sessionEndReason?: SessionEndReason | null;
    } = {},
  ): void {
    const prev = this.rememberedAgents.get(agentId);
    const liveReg = this.deps.getRegistration(agentId);
    const liveStartedAt = this.deps.registeredAt(agentId);
    const next: RememberedAgentState = {
      projectPath: identity.projectPath ?? prev?.projectPath ?? null,
      parentAgentId: identity.parentAgentId ?? prev?.parentAgentId ?? null,
      name: identity.name ?? prev?.name ?? null,
      runtime: extras.runtime ?? liveReg?.runtime ?? prev?.runtime ?? null,
      startedAt: extras.startedAt ?? liveStartedAt ?? prev?.startedAt ?? null,
      metadata: cloneMetadata(metadata),
      finalUsage: extras.finalUsage !== undefined ? extras.finalUsage : (prev?.finalUsage ?? null),
      sessionEndReason: extras.sessionEndReason !== undefined ? extras.sessionEndReason : (prev?.sessionEndReason ?? null),
    };
    setBoundedMap(this.rememberedAgents, agentId, next, MAX_REMEMBERED_AGENTS);
  }

  // ── Chat Event Tracking (RunUsageTracker & Live Host Facts) ────────────────

  private getOrCreateChatSession(event: ChatEvent): ChatSessionTracker {
    let s = this.chatSessions.get(event.agentId);
    if (s && s.sessionId === event.sessionId) return s;

    const reg = this.deps.getRegistration(event.agentId);
    const driver = this.deps.getChatDriver(event.agentId) ?? 'claude_agent_sdk';
    s = {
      sessionId: event.sessionId,
      driver,
      provider: nonEmptyOrNull(reg?.orchestrator),
      model: null,
      modelFromLive: false,
      effort: null,
      effortFromLive: false,
      contextChoice: null,
      contextEffectiveTokens: null,
      contextCompactAtTokens: null,
      contextUsageUsed: null,
      contextUsageSize: null,
      tracker: new RunUsageTracker(driver, Number.MAX_SAFE_INTEGER, false),
      lastTurnUsage: null,
      lastTurnUsageAt: null,
      lastTurnUsageConsumed: false,
    };
    this.chatSessions.set(event.agentId, s);
    return s;
  }

  private handleChatEvent(event: ChatEvent): void {
    if (this.registrations.size === 0) return;
    if (this.isScribeHelper(event.agentId)) return;

    if (event.type === 'session_started') {
      const d = event.data;
      const s: ChatSessionTracker = {
        sessionId: event.sessionId,
        driver: d.driver,
        provider: nonEmptyOrNull(d.provider),
        model: nonEmptyOrNull(d.model),
        modelFromLive: !!d.model,
        effort: null,
        effortFromLive: false,
        contextChoice: null,
        contextEffectiveTokens: null,
        contextCompactAtTokens: null,
        contextUsageUsed: null,
        contextUsageSize: null,
        tracker: new RunUsageTracker(d.driver, Number.MAX_SAFE_INTEGER, d.resumed === true),
        lastTurnUsage: null,
        lastTurnUsageAt: null,
        lastTurnUsageConsumed: false,
      };
      this.chatSessions.set(event.agentId, s);
      const identity = this.resolveIdentity(event.agentId);
      const metadata = this.resolveHostMetadata(event.agentId, identity.durableConfig);
      this.rememberAgent(event.agentId, identity, metadata, {
        runtime: 'chat',
        startedAt: this.deps.registeredAt(event.agentId) ?? event.ts,
        finalUsage: null,
        sessionEndReason: null,
      });
      return;
    }

    // Never read agent_message, agent_thought, tool_call, etc. for host metadata.
    switch (event.type) {
      case 'session_info': {
        const s = this.getOrCreateChatSession(event);
        if (event.data.model !== undefined) {
          s.model = nonEmptyOrNull(event.data.model);
          s.modelFromLive = true;
        }
        if (event.data.effort !== undefined) {
          s.effort = nonEmptyOrNull(event.data.effort);
          s.effortFromLive = true;
        }
        if (event.data.contextRequest?.tier !== undefined) {
          s.contextChoice = nonEmptyOrNull(event.data.contextRequest.tier);
        }
        if (event.data.contextLimits) {
          if (event.data.contextLimits.effectiveTokens !== null) {
            s.contextEffectiveTokens = finiteNonNegativeOrNull(event.data.contextLimits.effectiveTokens);
          }
          if (event.data.contextLimits.compactAtTokens !== null) {
            s.contextCompactAtTokens = finiteNonNegativeOrNull(event.data.contextLimits.compactAtTokens);
          }
        }
        return;
      }
      case 'model_changed': {
        const s = this.getOrCreateChatSession(event);
        s.model = nonEmptyOrNull(event.data.modelId);
        s.modelFromLive = true;
        // Mirrors usage-attribution-log: never carry a prior model's effort across a model change.
        s.effort = nonEmptyOrNull(event.data.effort);
        s.effortFromLive = true;
        return;
      }
      case 'turn_started': {
        const s = this.getOrCreateChatSession(event);
        this.pendingChatTurnEnds.delete(event.agentId);
        s.tracker.turnStarted(event.turnId, event.ts);
        return;
      }
      case 'usage': {
        const s = this.getOrCreateChatSession(event);
        if (event.data.scope === 'turn' && !s.tracker.hasOpenTurns) {
          s.tracker.turnStarted(event.turnId, event.ts);
        }
        s.tracker.usage(event.data, event.turnId);
        if (event.data.context) {
          s.contextUsageUsed = finiteNonNegativeOrNull(event.data.context.used);
          s.contextUsageSize = finiteNonNegativeOrNull(event.data.context.size);
        }
        return;
      }
      case 'subagent': {
        const s = this.chatSessions.get(event.agentId);
        s?.tracker.subagentDeclared(event.data.subagentId);
        return;
      }
      case 'error': {
        const s = this.chatSessions.get(event.agentId);
        s?.tracker.error(event.data.code);
        return;
      }
      case 'turn_ended': {
        const s = this.getOrCreateChatSession(event);
        const sample = s.tracker.turnEnded(event.turnId, event.data, event.ts);
        const usage = sample ? usageFromSample(sample) : emptyUsage(finiteNonNegativeOrNull(event.data.durationMs));
        s.lastTurnUsage = usage;
        s.lastTurnUsageAt = event.ts;
        s.lastTurnUsageConsumed = false;

        // Back-fill turn.ended / helper.finished emitted synchronously before this listener ran.
        const pending = this.pendingChatTurnEnds.get(event.agentId);
        if (pending && pending.length > 0) {
          for (const evt of pending) {
            evt.usage = cloneUsage(usage);
          }
          s.lastTurnUsageConsumed = true;
          this.pendingChatTurnEnds.delete(event.agentId);
        }
        return;
      }
      case 'session_ended': {
        const s = this.chatSessions.get(event.agentId);
        const identity = this.resolveIdentity(event.agentId);
        const metadata = this.resolveHostMetadata(event.agentId, identity.durableConfig);
        let finalUsage: ScribeUsageFigures | null = null;
        if (s && event.data.reason !== 'fallback') {
          const finals = s.tracker.finalSamples(event.ts);
          const chosen = finals.find((sample) => sample.scope === 'inclusive') ?? finals[0];
          finalUsage = chosen ? usageFromSample(chosen) : (s.lastTurnUsage ? cloneUsage(s.lastTurnUsage) : null);
        }
        this.rememberAgent(event.agentId, identity, metadata, {
          runtime: 'chat',
          finalUsage,
          sessionEndReason: event.data.reason,
        });
        this.chatSessions.delete(event.agentId);
        this.pendingChatTurnEnds.delete(event.agentId);
        return;
      }
      default:
        return;
    }
  }

  // ── Message Queue & Pickup Telemetry ──────────────────────────────────────

  private handleLocalQueueTransition(transition: LocalQueueTransition): void {
    if (this.registrations.size === 0) return;
    const identity = this.resolveIdentity(transition.agentId);
    if (this.isScribeHelper(transition.agentId, identity.durableConfig)) return;
    const machineId = this.currentMachineId();
    const matchedRegistrationIds = this.matchTargets({
      agentId: transition.agentId,
      parentAgentId: identity.parentAgentId,
      projectId: identity.projectId,
      machineId,
      includeParentMatch: false,
    });
    if (matchedRegistrationIds.length === 0) return;

    const state = normalizeLocalQueueState(transition.status, transition.reason);
    const metadata = this.resolveHostMetadata(transition.agentId, identity.durableConfig);
    this.pushEvent({
      ts: transition.at,
      type: 'message.queue',
      transport: 'local_chat',
      state,
      agentId: boundPlainString(transition.agentId, MAX_ID_CHARS),
      parentAgentId: identity.parentAgentId,
      projectId: identity.projectId,
      machineId,
      metadata: cloneMetadata(metadata),
      matchedRegistrationIds,
      messageId: boundPlainString(transition.messageId, MAX_ID_CHARS),
      senderAgentId: null,
      source: nonEmptyOrNull(transition.source, 64),
      queuedAt: finiteNonNegativeOrNull(transition.queuedAt),
      waitedMs: finiteNonNegativeOrNull(transition.waitedMs),
      queueDepth: finiteNonNegativeOrNull(transition.queueDepth),
      messageCount: finiteNonNegativeOrNull(transition.messageCount),
      attempts: null,
      reason: transition.reason ? scrubAndBound(transition.reason, MAX_ERROR_CHARS, scrubStructuredDetail).text : null,
      usage: null,
    });
  }

  private handleAnnexDeliveryTransition(transition: AnnexDeliveryTransition): void {
    if (this.registrations.size === 0) return;
    const state = normalizeAnnexDeliveryState(transition.state);
    if (!state) return;

    const parsedTarget = parseAgentAddress(transition.targetId);
    const localMachine = this.currentMachineId();
    let rawTargetAgent = parsedTarget.agentId || transition.targetId;
    let rawTargetMachine = parsedTarget.machine;
    if (!rawTargetMachine) {
      const atIdx = transition.targetId.lastIndexOf('@');
      if (atIdx > 0 && atIdx < transition.targetId.length - 1) {
        rawTargetAgent = transition.targetId.slice(0, atIdx);
        rawTargetMachine = transition.targetId.slice(atIdx + 1);
      }
    }
    const targetAgentId = boundPlainString(rawTargetAgent, MAX_ID_CHARS);
    const targetMachine = rawTargetMachine ? normalizeMachineId(rawTargetMachine) : localMachine;
    const senderIdentity = this.resolveIdentity(transition.callerId);
    if (this.isScribeHelper(targetAgentId) || this.isScribeHelper(transition.callerId, senderIdentity.durableConfig)) {
      return;
    }

    const targetMatches = this.matchTargets({
      agentId: targetAgentId,
      parentAgentId: null,
      projectId: null,
      machineId: targetMachine,
      includeParentMatch: false,
    });
    const senderMatches = this.matchTargets({
      agentId: transition.callerId,
      parentAgentId: senderIdentity.parentAgentId,
      projectId: senderIdentity.projectId,
      machineId: localMachine,
      includeParentMatch: false,
    });
    const matchedRegistrationIds = [...new Set([...targetMatches, ...senderMatches])].slice(0, MAX_MATCHED_REGISTRATIONS);
    if (matchedRegistrationIds.length === 0) return;

    const metadata = this.resolveHostMetadata(transition.callerId, senderIdentity.durableConfig);
    this.pushEvent({
      ts: transition.at,
      type: 'message.queue',
      transport: 'annex',
      state,
      agentId: targetAgentId,
      parentAgentId: null,
      projectId: senderIdentity.projectId,
      machineId: targetMachine,
      metadata: cloneMetadata(metadata),
      matchedRegistrationIds,
      messageId: boundPlainString(transition.callId, MAX_ID_CHARS),
      senderAgentId: nonEmptyOrNull(transition.callerId, MAX_ID_CHARS),
      source: nonEmptyOrNull(transition.tool, 64),
      queuedAt: finiteNonNegativeOrNull(transition.queuedAt),
      waitedMs: finiteNonNegativeOrNull(transition.waitedMs),
      queueDepth: null,
      messageCount: 1,
      attempts: finiteNonNegativeOrNull(transition.attempts),
      reason: transition.reason ? scrubAndBound(transition.reason, MAX_ERROR_CHARS, scrubStructuredDetail).text : null,
      usage: null,
    });
  }

  // ── App Event Bus Ingestion ────────────────────────────────────────────────

  private emptyHostMetadata(): ScribeHostMetadata {
    return {
      provider: null,
      model: null,
      canonicalModelId: null,
      effort: null,
      contextWindow: { choice: null, usableTokens: null, compactAtTokens: null, usedTokens: null },
      routingMode: null,
      routingReason: null,
    };
  }

  private matchDeviceTargets(deviceMachineId: string): string[] {
    if (this.registrations.size === 0) return [];
    const matched: string[] = [];
    for (const reg of this.registrations.values()) {
      if (matched.length >= MAX_MATCHED_REGISTRATIONS) break;
      const covers = reg.targets.some((t) => {
        if (t.kind === 'all_readable') return !t.machineId || t.machineId === deviceMachineId;
        if (t.kind === 'machine') return t.machineId === deviceMachineId;
        return t.machineId === deviceMachineId;
      });
      if (covers) matched.push(reg.id);
    }
    return matched;
  }

  private handleNonAgentAppEvent(
    event: Extract<
      AppEvent,
      | { type: 'git.commit' | 'git.branch_switched' | 'git.remote_updated' }
      | { type: 'device.online' | 'device.offline' }
      | { type: 'group_project.message_posted' | 'group_project.member_joined' | 'group_project.member_left' }
    >,
  ): void {
    const localMachine = this.currentMachineId();
    switch (event.type) {
      case 'git.commit':
      case 'git.branch_switched':
      case 'git.remote_updated': {
        const projectId = this.projectIdForPath(event.repoPath);
        const agentId = nonEmptyOrNull(event.agentId, MAX_ID_CHARS);
        const identity = agentId ? this.resolveIdentity(agentId, { projectPath: event.repoPath }) : null;
        if (agentId && this.isScribeHelper(agentId, identity?.durableConfig)) return;
        const matched = this.matchTargets({
          agentId: agentId ?? '',
          parentAgentId: identity?.parentAgentId ?? null,
          projectId,
          machineId: localMachine,
          includeParentMatch: false,
        });
        if (matched.length === 0) return;
        const metadata = agentId && identity
          ? this.resolveHostMetadata(agentId, identity.durableConfig)
          : this.emptyHostMetadata();
        const base = {
          ts: event.at,
          agentId,
          parentAgentId: identity?.parentAgentId ?? null,
          projectId,
          machineId: localMachine,
          metadata: cloneMetadata(metadata),
          matchedRegistrationIds: matched,
          usage: null as null,
        };
        const branch = scrubAndBound(event.branch ?? '', MAX_NAME_CHARS, scrubInteractionText).text;
        if (event.type === 'git.commit') {
          this.pushEvent({ ...base, type: 'git.commit', branch });
        } else if (event.type === 'git.branch_switched') {
          const prev = event.previousBranch ? scrubAndBound(event.previousBranch, MAX_NAME_CHARS, scrubInteractionText).text : null;
          this.pushEvent({ ...base, type: 'git.branch_switched', branch, previousBranch: prev });
        } else {
          const remote = scrubAndBound(event.remote ?? '', MAX_NAME_CHARS, scrubInteractionText).text;
          this.pushEvent({ ...base, type: 'git.remote_updated', branch, remote });
        }
        return;
      }

      case 'device.online':
      case 'device.offline': {
        const deviceMachineId = normalizeMachineId(event.device.id);
        const matched = this.matchDeviceTargets(deviceMachineId);
        if (matched.length === 0) return;
        this.pushEvent({
          ts: event.at,
          type: event.type,
          agentId: null,
          parentAgentId: null,
          projectId: null,
          machineId: deviceMachineId,
          metadata: this.emptyHostMetadata(),
          matchedRegistrationIds: matched,
          deviceName: scrubAndBound(event.device.name ?? '', MAX_NAME_CHARS, scrubInteractionText).text,
          deviceKind: event.device.kind,
          usage: null,
        });
        return;
      }

      case 'group_project.message_posted':
      case 'group_project.member_joined':
      case 'group_project.member_left': {
        const parsedMember = 'memberAddress' in event ? parseAgentAddress(event.memberAddress) : null;
        const memberAgentId = parsedMember ? nonEmptyOrNull(parsedMember.agentId, MAX_ID_CHARS) : null;
        const memberMachine = parsedMember?.machine ? normalizeMachineId(parsedMember.machine) : localMachine;
        const matched = this.matchTargets({
          agentId: memberAgentId ?? '',
          parentAgentId: null,
          projectId: null,
          machineId: memberMachine,
          includeParentMatch: false,
        });
        if (matched.length === 0) return;
        const base = {
          ts: event.at,
          agentId: memberAgentId,
          parentAgentId: null as string | null,
          projectId: null as string | null,
          machineId: memberMachine,
          metadata: this.emptyHostMetadata(),
          matchedRegistrationIds: matched,
          groupProjectId: boundPlainString(event.groupProjectId, MAX_ID_CHARS),
          usage: null as null,
        };
        if (event.type === 'group_project.message_posted') {
          this.pushEvent({
            ...base,
            type: 'group_project.message_posted',
            topic: scrubAndBound(event.topic ?? '', MAX_NAME_CHARS, scrubStructuredDetail).text,
          });
        } else {
          this.pushEvent({
            ...base,
            type: event.type,
            memberAddress: scrubAndBound(event.memberAddress ?? '', MAX_ID_CHARS, scrubInteractionText).text,
          });
        }
        return;
      }
    }
  }

  private handleAppEvent(event: AppEvent): void {
    if (this.registrations.size === 0) return;

    switch (event.type) {
      case 'git.commit':
      case 'git.branch_switched':
      case 'git.remote_updated':
      case 'device.online':
      case 'device.offline':
      case 'group_project.message_posted':
      case 'group_project.member_joined':
      case 'group_project.member_left':
        this.handleNonAgentAppEvent(event);
        return;
      case 'agent.awake':
      case 'agent.asleep':
      case 'agent.created':
      case 'agent.deleted':
      case 'turn.started':
      case 'turn.ended':
      case 'agent.waiting':
      case 'agent.error':
      case 'agent.compacted':
      case 'agent.quick_finished':
      case 'helper.finished':
        break;
      default:
        return;
    }

    const hints = {
      ...('projectPath' in event && event.projectPath ? { projectPath: event.projectPath } : {}),
      ...('parentAgentId' in event && event.parentAgentId ? { parentAgentId: event.parentAgentId } : {}),
      ...('name' in event && event.name ? { name: event.name } : {}),
    };
    const identity = this.resolveIdentity(event.agentId, hints);
    if (this.isScribeHelper(event.agentId, identity.durableConfig)) {
      // Remember that this agent is a scribe helper so even late agent.deleted / agent.asleep events stay excluded.
      const prev = this.rememberedAgents.get(event.agentId);
      setBoundedMap(
        this.rememberedAgents,
        event.agentId,
        {
          projectPath: identity.projectPath ?? prev?.projectPath ?? null,
          parentAgentId: identity.parentAgentId ?? prev?.parentAgentId ?? null,
          name: identity.name ?? prev?.name ?? null,
          runtime: prev?.runtime ?? null,
          startedAt: prev?.startedAt ?? null,
          metadata: prev?.metadata ?? this.emptyHostMetadata(),
          finalUsage: prev?.finalUsage ?? null,
          sessionEndReason: prev?.sessionEndReason ?? null,
          scribe: true,
        },
        MAX_REMEMBERED_AGENTS,
      );
      if (event.type === 'agent.asleep') this.pendingSleepInfo.delete(event.agentId);
      return;
    }
    const machineId = this.currentMachineId();
    const includeParentMatch = event.type === 'helper.finished' || event.type === 'agent.quick_finished';
    const matchedRegistrationIds = this.matchTargets({
      agentId: event.agentId,
      parentAgentId: identity.parentAgentId,
      projectId: identity.projectId,
      machineId,
      includeParentMatch,
    });
    const metadata = this.resolveHostMetadata(event.agentId, identity.durableConfig);

    if (event.type === 'agent.awake') {
      const reg = this.deps.getRegistration(event.agentId);
      this.rememberAgent(event.agentId, identity, metadata, {
        runtime: reg?.runtime ?? null,
        startedAt: this.deps.registeredAt(event.agentId) ?? event.at,
        finalUsage: null,
        sessionEndReason: null,
      });
    } else if (event.type !== 'agent.asleep') {
      this.rememberAgent(event.agentId, identity, metadata);
    }

    const sleepRecord = event.type === 'agent.asleep' ? this.pendingSleepInfo.get(event.agentId) : undefined;
    if (event.type === 'agent.asleep') {
      this.pendingSleepInfo.delete(event.agentId);
    }

    if (matchedRegistrationIds.length === 0) {
      // Still check parent-targeted watchers for helper sleep snapshots!
      if (event.type === 'agent.asleep' && identity.parentAgentId) {
        const snapshotMatches = this.matchTargets({
          agentId: event.agentId,
          parentAgentId: identity.parentAgentId,
          projectId: identity.projectId,
          machineId,
          includeParentMatch: true,
        });
        if (snapshotMatches.length > 0) {
          this.scheduleSleepSnapshot(event, identity, machineId, snapshotMatches, sleepRecord);
        }
      }
      return;
    }

    const base: Omit<ScribeEventBase, 'seq'> = {
      ts: event.at,
      agentId: boundPlainString(event.agentId, MAX_ID_CHARS),
      parentAgentId: identity.parentAgentId,
      projectId: identity.projectId,
      machineId,
      metadata: cloneMetadata(metadata),
      matchedRegistrationIds,
    };

    switch (event.type) {
      case 'agent.awake':
        this.pushEvent({ ...base, type: 'agent.awake', usage: null });
        return;

      case 'agent.asleep': {
        const remembered = this.rememberedAgents.get(event.agentId);
        const session = this.chatSessions.get(event.agentId);
        const usage = remembered?.finalUsage
          ? cloneUsage(remembered.finalUsage)
          : (session?.lastTurnUsage ? cloneUsage(session.lastTurnUsage) : null);
        this.pushEvent({
          ...base,
          type: 'agent.asleep',
          exitCode: finiteIntegerOrNull(event.exitCode),
          sleepReason: sleepRecord?.info.reason ?? null,
          usage,
        });
        if (identity.parentAgentId) {
          const snapshotMatches = this.matchTargets({
            agentId: event.agentId,
            parentAgentId: identity.parentAgentId,
            projectId: identity.projectId,
            machineId,
            includeParentMatch: true,
          });
          if (snapshotMatches.length > 0) {
            this.scheduleSleepSnapshot(event, identity, machineId, snapshotMatches, sleepRecord);
          }
        }
        return;
      }

      case 'agent.created':
        this.pushEvent({ ...base, type: 'agent.created', name: identity.name, usage: null });
        return;

      case 'agent.deleted':
        this.pushEvent({ ...base, type: 'agent.deleted', name: identity.name, usage: null });
        return;

      case 'turn.started':
        this.pushEvent({
          ...base,
          type: 'turn.started',
          via: event.via,
          ...(event.continuation ? { continuation: true as const } : {}),
          ...(event.prompt ? { prompt: true as const } : {}),
          usage: null,
        });
        return;

      case 'turn.ended': {
        const { usage, needsBackfill } = this.consumeOrDeferTurnUsage(event.agentId, event.via, event.at);
        const collected = this.pushEvent({
          ...base,
          type: 'turn.ended',
          via: event.via,
          outcome: event.outcome,
          usage,
        }) as ScribeTurnEndedEvent;
        if (needsBackfill) this.trackPendingChatTurnEnd(event.agentId, collected);
        return;
      }

      case 'agent.waiting':
        this.pushEvent({
          ...base,
          type: 'agent.waiting',
          via: event.via,
          reason: event.reason,
          pendingQuestion: event.pendingQuestion ?? null,
          pendingPermission: event.pendingPermission ?? null,
          usage: null,
        });
        return;

      case 'agent.error': {
        const clean = scrubAndBound(event.message ?? '', MAX_ERROR_CHARS, scrubStructuredDetail);
        this.pushEvent({
          ...base,
          type: 'agent.error',
          via: event.via,
          message: clean.text,
          ...(clean.truncated ? { messageTruncated: true as const } : {}),
          usage: null,
        });
        return;
      }

      case 'agent.compacted':
        this.pushEvent({ ...base, type: 'agent.compacted', usage: null });
        return;

      case 'agent.quick_finished': {
        const cleanName = scrubAndBound(event.name ?? '', MAX_NAME_CHARS, scrubInteractionText).text;
        this.pushEvent({
          ...base,
          type: 'agent.quick_finished',
          name: cleanName,
          owner: event.owner,
          durationMs: finiteNonNegativeOrNull(event.durationMs),
          outcome: event.outcome,
          usage: emptyUsage(finiteNonNegativeOrNull(event.durationMs)),
        });
        return;
      }

      case 'helper.finished': {
        const session = this.chatSessions.get(event.agentId);
        const hasFresh = session?.lastTurnUsage && session.lastTurnUsageAt === event.at;
        const usage = hasFresh && session?.lastTurnUsage ? cloneUsage(session.lastTurnUsage) : emptyUsage();
        const collected = this.pushEvent({
          ...base,
          type: 'helper.finished',
          usage,
        }) as ScribeHelperFinishedEvent;
        if (!hasFresh && this.pendingChatTurnEnds.has(event.agentId)) {
          this.trackPendingChatTurnEnd(event.agentId, collected);
        }
        return;
      }
    }
  }

  private consumeOrDeferTurnUsage(
    agentId: string,
    via: TurnVia,
    at: number,
  ): { usage: ScribeUsageFigures; needsBackfill: boolean } {
    if (via !== 'chat') return { usage: emptyUsage(), needsBackfill: false };
    const session = this.chatSessions.get(agentId);
    if (session?.lastTurnUsage && !session.lastTurnUsageConsumed && session.lastTurnUsageAt === at) {
      session.lastTurnUsageConsumed = true;
      return { usage: cloneUsage(session.lastTurnUsage), needsBackfill: false };
    }
    return { usage: emptyUsage(), needsBackfill: true };
  }

  private trackPendingChatTurnEnd(agentId: string, event: ScribeTurnEndedEvent | ScribeHelperFinishedEvent): void {
    const list = this.pendingChatTurnEnds.get(agentId) ?? [];
    if (list.length < 4) list.push(event);
    this.pendingChatTurnEnds.set(agentId, list);
  }

  // ── Helper Snapshot Capture ────────────────────────────────────────────────

  private scheduleSleepSnapshot(
    event: Extract<AppEvent, { type: 'agent.asleep' }>,
    identity: {
      projectPath: string | null;
      projectId: string | null;
      parentAgentId: string | null;
      name: string | null;
      durableConfig: Readonly<DurableAgentConfig> | null;
    },
    machineId: string,
    matchedRegistrationIds: string[],
    sleepRecord: PendingSleepRecord | undefined,
  ): void {
    const remembered = this.rememberedAgents.get(event.agentId);
    const reason = sleepReasonToSnapshotReason(sleepRecord?.info, remembered?.sessionEndReason ?? null, event.exitCode);
    const task = (async () => {
      try {
        await this.ensureProjectsLoaded();
        const projectId = identity.projectId ?? this.projectIdForPath(identity.projectPath);
        await this.buildAndRecordHelperSnapshot({
          agentId: event.agentId,
          parentAgentId: identity.parentAgentId,
          projectPath: identity.projectPath,
          projectId,
          machineId,
          reason,
          ts: event.at,
          matchedRegistrationIds,
          durableConfig: identity.durableConfig,
        });
      } catch {
        // telemetry-exempt: async sleep snapshot failure never affects agent exit
      }
    })();
    this.pendingSnapshots.add(task);
    void task.finally(() => {
      this.pendingSnapshots.delete(task);
    });
  }

  private async buildAndRecordHelperSnapshot(input: {
    agentId: string;
    parentAgentId: string | null;
    projectPath: string | null;
    projectId: string | null;
    machineId: string;
    reason: HelperSnapshotReason;
    ts: number;
    matchedRegistrationIds: string[];
    durableConfig: Readonly<DurableAgentConfig> | null;
    precomputedChecks?: HelperDisposeChecks;
  }): Promise<ScribeHelperSnapshotEvent> {
    const remembered = this.rememberedAgents.get(input.agentId);
    const liveReg = this.deps.getRegistration(input.agentId);
    const runtime: RegistryRuntime | null =
      liveReg?.runtime
      ?? remembered?.runtime
      ?? (input.durableConfig?.runtimeMode === 'terminal' ? 'pty' : input.durableConfig?.runtimeMode === 'chat' ? 'chat' : null);

    const startedAt = this.deps.registeredAt(input.agentId) ?? remembered?.startedAt ?? null;
    const durationMs = startedAt !== null && input.ts >= startedAt ? Math.trunc(input.ts - startedAt) : null;

    const metadata = this.resolveHostMetadata(input.agentId, input.durableConfig);
    const session = this.chatSessions.get(input.agentId);
    const usage = remembered?.finalUsage
      ? cloneUsage(remembered.finalUsage)
      : (session?.lastTurnUsage ? cloneUsage(session.lastTurnUsage) : emptyUsage(durationMs));

    const disposeChecks = await this.resolveDisposeChecks(input.projectPath, input.agentId, input.precomputedChecks);
    const handoff = normalizeHandoff(input.durableConfig?.handoff);
    const transcript = await this.readBoundedTranscriptTail(input.agentId, runtime, input.durableConfig);

    const rawName = input.durableConfig?.name ?? remembered?.name ?? this.deps.knownAgent(input.agentId)?.name ?? null;
    const name = rawName ? scrubAndBound(rawName, MAX_NAME_CHARS, scrubInteractionText).text : null;

    return this.pushEvent({
      ts: input.ts,
      type: 'helper.snapshot',
      agentId: boundPlainString(input.agentId, MAX_ID_CHARS),
      parentAgentId: input.parentAgentId,
      projectId: input.projectId,
      machineId: input.machineId,
      metadata: cloneMetadata(metadata),
      matchedRegistrationIds: input.matchedRegistrationIds,
      reason: input.reason,
      name,
      runtime,
      durationMs,
      usage,
      disposeChecks,
      handoff,
      transcriptTail: transcript.lines,
      transcriptUnavailable: transcript.unavailable,
      ...(transcript.truncated ? { transcriptTruncated: true as const } : {}),
    }) as ScribeHelperSnapshotEvent;
  }

  private async resolveDisposeChecks(
    projectPath: string | null,
    agentId: string,
    precomputed?: HelperDisposeChecks,
  ): Promise<ScribeHelperDisposeChecks> {
    if (precomputed) return normalizeDisposeChecks(precomputed);
    if (!projectPath) {
      return { dirty: null, unpushed: null, unmerged: null, error: null };
    }
    try {
      const checks = await this.deps.getDisposeChecks(projectPath, agentId);
      return normalizeDisposeChecks(checks);
    } catch (err) {
      // telemetry-exempt: dispose check failure is recorded on the snapshot itself
      const msg = err instanceof Error ? err.message : String(err);
      return {
        dirty: null,
        unpushed: null,
        unmerged: null,
        error: scrubAndBound(msg, MAX_ERROR_CHARS, scrubStructuredDetail).text,
      };
    }
  }

  private async readBoundedTranscriptTail(
    agentId: string,
    runtime: RegistryRuntime | null,
    durableConfig: Readonly<DurableAgentConfig> | null,
  ): Promise<{ lines: string[]; unavailable: boolean; truncated: boolean }> {
    if (runtime === 'pty' || durableConfig?.runtimeMode === 'terminal') {
      return { lines: [], unavailable: true, truncated: false };
    }
    try {
      if (!this.deps.transcriptExists(agentId)) {
        return { lines: [], unavailable: true, truncated: false };
      }
      const events = await this.deps.readChatTranscriptTail(agentId, MAX_TRANSCRIPT_READ_EVENTS);
      const rendered = chatEventsToText(events, MAX_TRANSCRIPT_TAIL_LINES + 1);
      const bounded = boundAndScrubTranscriptText(rendered);
      return { lines: bounded.lines, unavailable: false, truncated: bounded.truncated };
    } catch {
      // telemetry-exempt: unreadable transcript marks transcriptUnavailable without failing snapshot
      return { lines: [], unavailable: true, truncated: false };
    }
  }

  // ── Ring Storage & Listener Dispatch ───────────────────────────────────────

  private pushEvent(input: ScribeCollectedEventInput): ScribeCollectedEvent {
    const event = { ...input, seq: ++this.seq } as ScribeCollectedEvent;
    this.ring.push(event);
    while (this.ring.length > this.ringCapacity) {
      this.ring.shift();
    }
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch {
        // telemetry-exempt: a failing subscriber must never break host collection
      }
    }
    return event;
  }
}

// ── Default Main-Process Singleton ───────────────────────────────────────────

let singleton: ScribeEventCollector | null = null;

export function getScribeEventCollector(): ScribeEventCollector {
  if (!singleton) singleton = new ScribeEventCollector();
  return singleton;
}

export function registerScribeTargets(
  id: string,
  targets: readonly ScribeTarget[],
  kind: ScribeRegistrationKind = 'scribe',
): () => void {
  return getScribeEventCollector().registerTargets(id, targets, kind);
}

export function unregisterScribeTargets(id: string): boolean {
  return singleton ? singleton.unregisterTargets(id) : false;
}

export function hasActiveScribeTargets(): boolean {
  return singleton ? singleton.hasActiveRegistrations() : false;
}

export function listScribeRegistrations(): ScribeTargetRegistration[] {
  return singleton ? singleton.listRegistrations() : [];
}

export function readScribeEvents(options?: ReadScribeEventsOptions): ReadScribeEventsResult {
  return getScribeEventCollector().readEvents(options);
}

/**
 * Target-scoped read helper shared by local and remote `agent.observe` callers
 * to guarantee identical read-only result parity with zero side effects.
 */
export function readScopedObservedEvents(
  target: GrantCallTarget,
  options: ReadScribeEventsOptions = {},
): ReadScribeEventsResult {
  const scoped: ReadScribeEventsOptions = { ...options };
  if (target.kind === 'agent' && target.agentId) {
    scoped.agentId = target.agentId;
  }
  return readScribeEvents(scoped);
}

/**
 * Local read-only observation entry point under `agent.observe` grant checks.
 * Returns the exact same bounded JSON contract as `readObservedEventsForRemoteCaller`.
 */
export function readObservedEventsForCaller(
  callerId: string,
  target: GrantCallTarget,
  options: ReadScribeEventsOptions & { isDispatcher?: boolean } = {},
): McpToolResult {
  const { isDispatcher, ...readOpts } = options;
  const decision = grantCheck.decideGrant(callerId, 'agent.observe', target, isDispatcher);
  if (decision.outcome !== 'allow') {
    return {
      content: [{ type: 'text', text: 'This host does not allow agent.observe on that target.' }],
      isError: true,
    };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(readScopedObservedEvents(target, readOpts)) }],
  };
}

export async function pollScribeRemoteTargetsNow(): Promise<void> {
  if (!singleton) return;
  await singleton.pollRemoteTargetsNow();
}

export function onScribeCollectedEvent(listener: (event: ScribeCollectedEvent) => void): () => void {
  return getScribeEventCollector().onCollectedEvent(listener);
}

export function noteAgentSleepInfo(agentId: string, projectPath: string, info: AgentSleepInfo): void {
  singleton?.noteAgentSleepInfo(agentId, projectPath, info);
}

export async function captureHelperSnapshotBeforeDispose(
  projectPath: string,
  agent: Readonly<DurableAgentConfig>,
  checks: HelperDisposeChecks,
): Promise<ScribeHelperSnapshotEvent | null> {
  if (!singleton || !singleton.hasActiveRegistrations()) return null;
  return singleton.captureHelperSnapshotBeforeDispose(projectPath, agent, checks);
}

export async function flushScribePendingSnapshots(): Promise<void> {
  if (!singleton) return;
  await singleton.flushPendingSnapshots();
}

export function _resetScribeEventCollectorForTesting(): void {
  singleton?.reset();
  singleton = null;
}
