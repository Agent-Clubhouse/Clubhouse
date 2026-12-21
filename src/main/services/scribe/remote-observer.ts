/**
 * Remote Annex observation for ScribeEventCollector (#4752 PR 2).
 *
 * Bridges cross-computer observation without hard-blocking on #3667:
 * - Zero overhead when no registration covers a remote paired machine: attaches
 *   no satellite snapshot listeners and starts no poll timer.
 * - Strictly read-only: consumes Annex satellite snapshot pushes and performs
 *   bounded READ_TOOLS polling (`get_status`, `inspect_helper`) for covered
 *   remote agents/helpers on connected peers. Never wakes, messages, mutates,
 *   or triggers any model/token-spending work.
 * - Surfaces bounded, secret-scrubbed pending question and permission summaries
 *   (#4751) when remote agents enter `waiting_input` or `waiting_permission`.
 */

import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { HELPER_ROUTING_MODES, HELPER_ROUTING_REASONS, type HelperRoutingMode, type HelperRoutingReason } from '../../../shared/helper-routing';
import type { AgentSleepInfo, TurnOutcome } from '../../../shared/types';
import {
  scrubInteractionText,
  scrubStructuredDetail,
  type PendingPermissionSummary,
  type PendingQuestionSummary,
} from '../agent-runtime/pending-interaction-summary';
import { forwardAgentCall, forwardDispatcherRead } from '../annex-agent-calls';
import { getSatellite, getSatellites, onSatelliteSnapshot, type SatelliteConnection } from '../annex-client';
import { subscribe, parseRemoteAgentState, REMOTE_AGENT_OBSERVATION_VERSION, type RemoteAgentFeedEvent } from '../remote-agent-event-feed';
import { appLog } from '../log-service';
import { getDispatcherAgentId } from '../dispatcher/dispatcher-service';
import { remoteFederationController } from '../dispatcher-federation';
import type {
  ScribeContextWindowMetadata,
  ScribeHostMetadata,
  ScribeTarget,
  ScribeTargetRegistration,
} from './event-collector';

export const DEFAULT_REMOTE_POLL_INTERVAL_MS = 30_000;
export const MIN_REMOTE_POLL_INTERVAL_MS = 1_000;
export const MAX_REMOTE_POLL_TARGETS_PER_CYCLE = 16;
const MAX_REMOTE_TRACKED_AGENTS = 1000;
const MAX_STRING_CHARS = 500;
const MAX_ID_CHARS = 200;

export interface RemoteParsedStatus {
  sleepReason?: AgentSleepInfo['reason'] | null;
  exitCode?: number | null;
  running: boolean;
  runtime: 'chat' | 'pty' | 'headless' | null;
  turnState: 'idle' | 'running' | 'starting' | 'waiting_permission' | 'waiting_input' | 'error' | 'unknown';
  pendingQuestions: PendingQuestionSummary[];
  pendingPermissions: PendingPermissionSummary[];
}

export type RemoteObserveReadResult =
  | { ok: true; status: RemoteParsedStatus }
  | { ok: false; reason: string };

export interface RemoteObservedEvent {
  ts: number;
  type: 'agent.awake' | 'agent.asleep' | 'agent.created' | 'agent.deleted' | 'turn.started' | 'turn.ended' | 'agent.waiting' | 'agent.error';
  agentId: string;
  parentAgentId: string | null;
  projectId: string | null;
  machineId: string;
  name?: string | null;
  metadata: ScribeHostMetadata;
  matchedRegistrationIds: string[];
  exitCode?: number | null;
  sleepReason?: AgentSleepInfo['reason'] | null;
  via?: 'chat' | 'hook' | 'headless';
  outcome?: TurnOutcome;
  reason?: 'permission' | 'question';
  pendingQuestion?: PendingQuestionSummary | null;
  pendingPermission?: PendingPermissionSummary | null;
  message?: string;
}

export interface ScribeRemoteObserverDeps {
  onRemoteAgentEvent?(listener: (event: RemoteAgentFeedEvent) => void): () => void;
  now(): number;
  localMachineId(): string;
  onSatelliteSnapshot(listener: (machine: string) => void): () => void;
  getSatellites(): SatelliteConnection[];
  getSatellite(fingerprint: string): SatelliteConnection | null;
  readRemoteStatus(machineId: string, agentId: string, agentName: string): Promise<RemoteObserveReadResult>;
  inspectRemoteHelper(machineId: string, helperId: string): Promise<RemoteObserveReadResult>;
}

interface TrackedRemoteAgent {
  agentId: string;
  parentAgentId: string | null;
  projectId: string | null;
  machineId: string;
  name: string | null;
  status: string;
  turnState: RemoteParsedStatus['turnState'] | null;
  runtime: RemoteParsedStatus['runtime'];
  waitingFingerprint: string | null;
  errorMessage: string | null;
  metadata: ScribeHostMetadata;
}

interface SnapshotAgentRow {
  agentId: string;
  parentAgentId: string | null;
  projectId: string | null;
  name: string | null;
  status: string;
  sleepReason: AgentSleepInfo['reason'] | null;
  exitCode: number | null;
  detailedState: string | null;
  detailedMessage: string | null;
  metadata: ScribeHostMetadata;
}

function nonEmpty(value: unknown, maxChars = MAX_ID_CHARS): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

function emptyContextWindow(choice: string | null = null): ScribeContextWindowMetadata {
  return { choice, usableTokens: null, compactAtTokens: null, usedTokens: null };
}

function metadataFromSnapshotAgent(agent: Record<string, unknown>): ScribeHostMetadata {
  const provider = nonEmpty(agent.orchestrator);
  const rawModel = nonEmpty(agent.model);
  const model = rawModel && rawModel !== 'default' ? rawModel : null;
  const effort = nonEmpty(agent.effort);
  const contextChoice = nonEmpty(agent.contextWindow);
  const routing = agent.routing && typeof agent.routing === 'object' ? agent.routing as Record<string, unknown> : null;
  const routingMode = routing && typeof routing.mode === 'string' && (HELPER_ROUTING_MODES as readonly string[]).includes(routing.mode)
    ? routing.mode as HelperRoutingMode
    : null;
  const routingReason = routing && typeof routing.reason === 'string' && (HELPER_ROUTING_REASONS as readonly string[]).includes(routing.reason)
    ? routing.reason as HelperRoutingReason
    : null;
  return {
    provider,
    model,
    canonicalModelId: null,
    effort,
    contextWindow: emptyContextWindow(contextChoice),
    routingMode,
    routingReason,
  };
}

function scrubPendingQuestion(raw: PendingQuestionSummary): PendingQuestionSummary {
  return {
    questions: (raw.questions ?? []).slice(0, 10).map((q) => ({
      ...(q.header ? { header: scrubInteractionText(q.header).slice(0, 200) } : {}),
      prompt: scrubInteractionText(q.prompt ?? '').slice(0, 1000),
      ...(q.options ? {
        options: q.options.slice(0, 20).map((o) => ({
          label: scrubInteractionText(o.label ?? '').slice(0, 200),
          ...(o.description ? { description: scrubInteractionText(o.description).slice(0, 400) } : {}),
        })),
      } : {}),
      multiSelect: Boolean(q.multiSelect),
      allowFreeText: Boolean(q.allowFreeText),
      ...(q.optionsTruncated ? { optionsTruncated: q.optionsTruncated } : {}),
    })),
    ...(raw.routedTo ? { routedTo: scrubInteractionText(raw.routedTo).slice(0, 200) } : {}),
    ...(raw.questionsTruncated ? { questionsTruncated: raw.questionsTruncated } : {}),
    ...(raw.truncated ? { truncated: true } : {}),
  };
}

function scrubPendingPermission(raw: PendingPermissionSummary): PendingPermissionSummary {
  return {
    title: scrubStructuredDetail(raw.title ?? '').slice(0, 300),
    ...(raw.toolName ? { toolName: nonEmpty(raw.toolName, 200) ?? undefined } : {}),
    ...(raw.description ? { description: scrubStructuredDetail(raw.description).slice(0, 500) } : {}),
    ...(raw.reason ? { reason: scrubStructuredDetail(raw.reason).slice(0, 300) } : {}),
    ...(raw.detail ? { detail: scrubStructuredDetail(raw.detail).slice(0, 600) } : {}),
    ...(raw.truncated ? { truncated: true } : {}),
  };
}

function parseReadToolJson(content: ReadonlyArray<{ type: string; text?: string }> | undefined): Record<string, unknown> | null {
  if (!Array.isArray(content)) return null;
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i];
    if (part?.type !== 'text' || typeof part.text !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(part.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // telemetry-exempt: preamble text blocks are non-JSON; inspect the JSON payload block
    }
  }
  return null;
}

function parseRemoteStatusPayload(payload: Record<string, unknown>): RemoteParsedStatus | null {
  const statusStr = typeof payload.status === 'string' ? payload.status : undefined;
  const running = typeof payload.running === 'boolean'
    ? payload.running
    : statusStr === 'running' || statusStr === 'waiting_input' || statusStr === 'waiting_permission' || statusStr === 'idle' || statusStr === 'working';
  const rawRuntime = payload.runtime;
  const runtime: RemoteParsedStatus['runtime'] =
    rawRuntime === 'chat' ? 'chat' : rawRuntime === 'pty' || rawRuntime === 'terminal' ? 'pty' : rawRuntime === 'headless' ? 'headless' : null;
  const rawTurnState = typeof payload.turnState === 'string' ? payload.turnState : statusStr;
  const validStates = new Set<RemoteParsedStatus['turnState']>(['idle', 'running', 'starting', 'waiting_permission', 'waiting_input', 'error', 'unknown']);
  const turnState: RemoteParsedStatus['turnState'] =
    rawTurnState === 'working'
      ? 'running'
      : rawTurnState && validStates.has(rawTurnState as RemoteParsedStatus['turnState'])
        ? rawTurnState as RemoteParsedStatus['turnState']
        : running ? 'unknown' : 'idle';

  const pendingQuestions: PendingQuestionSummary[] = Array.isArray(payload.pendingQuestions)
    ? payload.pendingQuestions.slice(0, 8)
      .filter((q): q is PendingQuestionSummary => !!q && typeof q === 'object' && Array.isArray((q as PendingQuestionSummary).questions))
      .map(scrubPendingQuestion)
    : [];
  const pendingPermissions: PendingPermissionSummary[] = Array.isArray(payload.pendingPermissions)
    ? payload.pendingPermissions.slice(0, 8)
      .filter((p): p is PendingPermissionSummary => !!p && typeof p === 'object' && typeof (p as PendingPermissionSummary).title === 'string')
      .map(scrubPendingPermission)
    : [];

  return { running, runtime, turnState, pendingQuestions, pendingPermissions };
}

function extractSnapshotRows(sat: SatelliteConnection): SnapshotAgentRow[] {
  const snapshot = sat.snapshot;
  if (!snapshot) return [];
  const rows: SnapshotAgentRow[] = [];
  for (const [projectId, rawList] of Object.entries(snapshot.agents ?? {})) {
    if (projectId === DISPATCHER_PROJECT_ID || !Array.isArray(rawList)) continue;
    for (const raw of rawList) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const agent = raw as Record<string, unknown>;
      const agentId = nonEmpty(agent.id);
      if (!agentId || agent.disposedAt) continue;
      const status = typeof agent.status === 'string' ? agent.status : 'sleeping';
      const lastSleep = agent.lastSleep && typeof agent.lastSleep === 'object' ? agent.lastSleep as Record<string, unknown> : null;
      const sleepReason = typeof lastSleep?.reason === 'string' ? lastSleep.reason as AgentSleepInfo['reason'] : null;
      const exitCode = typeof lastSleep?.exitCode === 'number' && Number.isFinite(lastSleep.exitCode) ? Math.trunc(lastSleep.exitCode) : null;
      const detailed = agent.detailedStatus && typeof agent.detailedStatus === 'object' ? agent.detailedStatus as Record<string, unknown> : null;
      rows.push({
        agentId,
        parentAgentId: nonEmpty(agent.parentAgentId),
        projectId: nonEmpty(agent.projectId) ?? nonEmpty(projectId),
        name: nonEmpty(agent.name),
        status,
        sleepReason,
        exitCode,
        detailedState: nonEmpty(detailed?.state, 64),
        detailedMessage: nonEmpty(detailed?.message, MAX_STRING_CHARS),
        metadata: metadataFromSnapshotAgent(agent),
      });
    }
  }
  return rows;
}

export function createDefaultRemoteObserverDeps(localMachineId: () => string): ScribeRemoteObserverDeps {
  return {
    onRemoteAgentEvent: subscribe,
    now: () => Date.now(),
    localMachineId,
    onSatelliteSnapshot: (listener) => {
      try {
        return typeof onSatelliteSnapshot === 'function' ? onSatelliteSnapshot(listener) : () => {};
      } catch {
        // telemetry-exempt: partial mocks of annex-client fall back to no-op
        return () => {};
      }
    },
    getSatellites: () => {
      try {
        return typeof getSatellites === 'function' ? getSatellites() : [];
      } catch {
        // telemetry-exempt: partial mocks of annex-client return empty list
        return [];
      }
    },
    getSatellite: (fp) => {
      try {
        return typeof getSatellite === 'function' ? getSatellite(fp) : null;
      } catch {
        // telemetry-exempt: partial mocks of annex-client return null
        return null;
      }
    },
    readRemoteStatus: async (machineId, agentId, agentName) => {
      const callerId = getDispatcherAgentId();
      if (!callerId) return { ok: false, reason: 'no_dispatcher' };
      try {
        const res = await forwardAgentCall(callerId, `${agentId}@${machineId}`, agentName || agentId, 'get_status', {});
        if (res.isError) return { ok: false, reason: 'remote_refused' };
        const payload = parseReadToolJson(res.content);
        const parsed = payload ? parseRemoteStatusPayload(payload) : null;
        return parsed ? { ok: true, status: parsed } : { ok: false, reason: 'invalid_payload' };
      } catch {
        // telemetry-exempt: read-only status poll failure never interrupts host collector
        return { ok: false, reason: 'read_failed' };
      }
    },
    inspectRemoteHelper: async (machineId, helperId) => {
      const callerId = getDispatcherAgentId();
      const remoteCtrl = remoteFederationController(machineId);
      if (!callerId || !remoteCtrl?.agentId || !remoteCtrl.enabled) return { ok: false, reason: 'no_federation' };
      try {
        const res = await forwardDispatcherRead(
          callerId,
          `${remoteCtrl.agentId}@${machineId}`,
          'inspect_helper',
          { helper: helperId, lines: 1 },
          () => true,
        );
        if (res.isError) return { ok: false, reason: 'remote_refused' };
        const payload = parseReadToolJson(res.content);
        const parsed = payload ? parseRemoteStatusPayload(payload) : null;
        return parsed ? { ok: true, status: parsed } : { ok: false, reason: 'invalid_payload' };
      } catch {
        // telemetry-exempt: read-only helper inspect failure never interrupts host collector
        return { ok: false, reason: 'read_failed' };
      }
    },
  };
}

export class ScribeRemoteObserver {
  private readonly deps: ScribeRemoteObserverDeps;
  private readonly onEvent: (event: RemoteObservedEvent) => void;
  private readonly pollIntervalMs: number;

  private registrations: ScribeTargetRegistration[] = [];
  private stopSnapshotListener: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopFeedListener: (() => void) | null = null;
  private feedTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private pollCursor = 0;

  private readonly awaitingSnapshot = new Set<string>();
  private readonly pushMachines = new Map<string, string>();
  private readonly baselinedMachines = new Set<string>();
  private readonly tracked = new Map<string, TrackedRemoteAgent>();

  constructor(
    deps: ScribeRemoteObserverDeps,
    onEvent: (event: RemoteObservedEvent) => void,
    options: { pollIntervalMs?: number } = {},
  ) {
    this.deps = deps;
    this.onEvent = onEvent;
    const raw = options.pollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
    this.pollIntervalMs = Number.isFinite(raw) && raw >= MIN_REMOTE_POLL_INTERVAL_MS
      ? Math.floor(raw)
      : DEFAULT_REMOTE_POLL_INTERVAL_MS;
  }

  /** Synchronize active registrations; starts/stops remote listeners and polling automatically. */
  syncTargets(registrations: readonly ScribeTargetRegistration[]): void {
    this.registrations = registrations.map((r) => ({ id: r.id, kind: r.kind, targets: [...r.targets] }));
    if (this.hasRemoteCoverage()) {
      if (this.isActive()) {
        // Registration changes do not produce a new transport snapshot. Seed
        // newly covered identities from the already-admitted catalog/state cache.
        for (const sat of this.deps.getSatellites()) {
          if (this.hasPushState(sat)) this.seedPushTargets(sat);
        }
      }
      this.start();
    } else {
      this.stop();
    }
  }

  isActive(): boolean {
    return this.stopSnapshotListener !== null;
  }

  reset(): void {
    this.registrations = [];
    this.stop();
  }

  private hasRemoteCoverage(): boolean {
    const local = this.deps.localMachineId().toLowerCase();
    for (const reg of this.registrations) {
      for (const target of reg.targets) {
        if (target.kind === 'machine' && target.machineId !== local) return true;
        if (target.kind === 'all_readable' && (!target.machineId || target.machineId !== local)) return true;
        if ((target.kind === 'agent' || target.kind === 'project') && target.machineId && target.machineId !== local) return true;
      }
    }
    return false;
  }

  private start(): void {
    if (this.stopSnapshotListener) return;
    // Baseline currently connected satellites without firing synthetic creation bursts.
    for (const sat of this.deps.getSatellites()) {
      if (sat.state === 'connected' && sat.snapshot) {
        this.processSatelliteSnapshot(sat, false);
      }
    }
    this.stopSnapshotListener = this.deps.onSatelliteSnapshot((machine) => {
      const sat = this.deps.getSatellite(machine);
      if (sat && sat.state === 'connected' && sat.snapshot) {
        this.processSatelliteSnapshot(sat, true);
      }
    });
    this.stopFeedListener = this.deps.onRemoteAgentEvent?.((event) => {
      if (event.kind === 'connection') {
        const wasPush = this.pushMachines.has(event.machineId) || this.awaitingSnapshot.has(event.machineId);
        this.pushMachines.delete(event.machineId);
        if (wasPush) {
          this.awaitingSnapshot.add(event.machineId);
          this.baselinedMachines.delete(event.machineId);
          for (const [key, tracked] of this.tracked) if (tracked.machineId === event.machineId) this.tracked.delete(key);
        }
        this.updatePollTimer();
        return;
      }
      const sat = this.deps.getSatellite(event.machineId);
      if (!sat || sat.state !== 'connected' || !sat.snapshot) return;
      // Snapshots remain the catalog/lifecycle authority. Legacy frames omit
      // runtime and pending summaries, so agent events invalidate the read cache
      // rather than manufacturing incomplete Scribe events from their payloads.
      if (event.kind === 'snapshot') return;
      if (this.hasPushState(sat)) {
        if (event.kind !== 'agent:observation') return;
        const row = extractSnapshotRows(sat).find(row => row.agentId === event.agentId);
        if (!row) return; // Never admit quick/unknown agents from a pushed frame.
        if (event.state) {
          this.applyPushedStatus(sat, row, event.state);
          return;
        }
        // A producer violating its advertised schema loses poll suppression immediately.
        this.pushMachines.delete(event.machineId);
        this.updatePollTimer();
      }
      if (!event.agentId || !extractSnapshotRows(sat).some(row => row.agentId === event.agentId && row.status === 'running' && this.matchRemote({
        machineId: event.machineId, agentId: row.agentId, parentAgentId: row.parentAgentId,
        projectId: row.projectId, includeParentMatch: false,
      }).length > 0)) return;
      // Coalesce hook bursts; retain the existing bounded, fair read cycle.
      if (this.feedTimer) return;
      this.feedTimer = setTimeout(() => {
        this.feedTimer = null;
        void this.pollNow().catch(() => {
          appLog('core:annex-client', 'warn', 'Remote observation refresh failed');
        });
      }, 250);
      this.feedTimer.unref?.();
    }) ?? null;
    this.updatePollTimer();
  }

  private hasPushState(sat: SatelliteConnection): boolean {
    return !!sat.snapshotReceipt && this.pushMachines.get(sat.fingerprint.toLowerCase()) === sat.snapshotReceipt
      && sat.state === 'connected' && !sat.needsPairing && !sat.snapshotUnavailable && !sat.snapshot?.sessionPaused;
  }

  private updatePollTimer(): void {
    const legacy = this.deps.getSatellites().some(sat => !this.hasPushState(sat));
    if (legacy && !this.pollTimer) {
      this.pollTimer = setInterval(() => { void this.pollNow(); }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    } else if (!legacy && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private stop(): void {
    this.stopFeedListener?.();
    this.stopFeedListener = null;
    if (this.feedTimer) clearTimeout(this.feedTimer);
    this.feedTimer = null;
    this.stopSnapshotListener?.();
    this.stopSnapshotListener = null;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.awaitingSnapshot.clear();
    this.pushMachines.clear();
    this.baselinedMachines.clear();
    this.tracked.clear();
    this.pollCursor = 0;
  }

  private matchRemote(query: {
    machineId: string;
    agentId: string;
    parentAgentId: string | null;
    projectId: string | null;
    includeParentMatch: boolean;
  }): string[] {
    const local = this.deps.localMachineId().toLowerCase();
    if (query.machineId === local) return [];
    const matched: string[] = [];
    for (const reg of this.registrations) {
      if (reg.targets.some((t) => this.targetMatches(t, query))) {
        matched.push(reg.id);
      }
    }
    return matched;
  }

  private targetMatches(
    target: ScribeTarget,
    query: {
      machineId: string;
      agentId: string;
      parentAgentId: string | null;
      projectId: string | null;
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

  private rememberSnapshotRow(machineId: string, row: SnapshotAgentRow, status = row.status): void {
    this.rememberTracked(`${machineId}\u0000${row.agentId}`, {
      agentId: row.agentId, parentAgentId: row.parentAgentId, projectId: row.projectId,
      machineId, name: row.name, status, turnState: null, runtime: null,
      waitingFingerprint: null, errorMessage: row.detailedState === 'error' ? row.detailedMessage : null,
      metadata: row.metadata,
    });
  }

  private seedPushTargets(sat: SatelliteConnection): void {
    const machineId = sat.fingerprint.toLowerCase();
    for (const row of extractSnapshotRows(sat)) {
      if (this.tracked.has(`${machineId}\u0000${row.agentId}`) || !this.matchRemote({
        machineId, agentId: row.agentId, parentAgentId: row.parentAgentId,
        projectId: row.projectId, includeParentMatch: false,
      }).length) continue;
      const state = parseRemoteAgentState(sat.snapshot?.agentObservation?.states?.[row.agentId]);
      if (!state) continue;
      this.rememberSnapshotRow(machineId, row, state.running ? 'running' : 'sleeping');
      this.applyPushedStatus(sat, row, state);
    }
  }

  private processSatelliteSnapshot(sat: SatelliteConnection, emitDiffs: boolean): void {
    const machineId = sat.fingerprint.toLowerCase();
    const local = this.deps.localMachineId().toLowerCase();
    if (!machineId || machineId === local) return;

    this.awaitingSnapshot.delete(machineId);
    const alreadyBaselined = this.baselinedMachines.has(machineId);
    const shouldEmit = emitDiffs && alreadyBaselined;
    const rows = extractSnapshotRows(sat);
    const observation = sat.snapshot?.agentObservation;
    const complete = !!this.deps.onRemoteAgentEvent && !!sat.snapshotReceipt && observation?.version === REMOTE_AGENT_OBSERVATION_VERSION
      && typeof observation.lastSeq === 'number' && Number.isSafeInteger(observation.lastSeq) && observation.lastSeq >= 0
      && rows.every(row => parseRemoteAgentState(observation.states?.[row.agentId]));
    if (complete) this.pushMachines.set(machineId, sat.snapshotReceipt!);
    else this.pushMachines.delete(machineId);
    const seenKeys = new Set<string>();
    const ts = this.deps.now();

    for (const row of rows) {
      const matched = this.matchRemote({
        machineId,
        agentId: row.agentId,
        parentAgentId: row.parentAgentId,
        projectId: row.projectId,
        includeParentMatch: false,
      });
      if (matched.length === 0) continue;

      const key = `${machineId}\u0000${row.agentId}`;
      seenKeys.add(key);
      const prev = this.tracked.get(key);

      if (!prev) {
        this.rememberSnapshotRow(machineId, row);
        if (shouldEmit) {
          this.onEvent({
            ts,
            type: 'agent.created',
            agentId: row.agentId,
            parentAgentId: row.parentAgentId,
            projectId: row.projectId,
            machineId,
            name: row.name,
            metadata: row.metadata,
            matchedRegistrationIds: matched,
          });
        }
        continue;
      }

      const prevStatus = prev.status;
      prev.status = row.status;
      prev.parentAgentId = row.parentAgentId;
      prev.projectId = row.projectId;
      prev.name = row.name;
      prev.metadata = row.metadata;

      if (shouldEmit && prevStatus !== 'running' && row.status === 'running') {
        this.onEvent({
          ts,
          type: 'agent.awake',
          agentId: row.agentId,
          parentAgentId: row.parentAgentId,
          projectId: row.projectId,
          machineId,
          metadata: row.metadata,
          matchedRegistrationIds: matched,
        });
      } else if (shouldEmit && prevStatus === 'running' && row.status !== 'running') {
        prev.turnState = null;
        prev.waitingFingerprint = null;
        this.onEvent({
          ts,
          type: 'agent.asleep',
          agentId: row.agentId,
          parentAgentId: row.parentAgentId,
          projectId: row.projectId,
          machineId,
          metadata: row.metadata,
          matchedRegistrationIds: matched,
          exitCode: row.exitCode,
          sleepReason: row.sleepReason,
        });
      }

      if (shouldEmit && row.detailedState === 'error' && row.detailedMessage && row.detailedMessage !== prev.errorMessage) {
        prev.errorMessage = row.detailedMessage;
        this.onEvent({
          ts,
          type: 'agent.error',
          agentId: row.agentId,
          parentAgentId: row.parentAgentId,
          projectId: row.projectId,
          machineId,
          metadata: row.metadata,
          matchedRegistrationIds: matched,
          via: prev.runtime === 'pty' ? 'hook' : 'chat',
          message: scrubStructuredDetail(row.detailedMessage),
        });
      } else if (row.detailedState !== 'error') {
        prev.errorMessage = null;
      }
    }

    if (shouldEmit) {
      for (const [key, prev] of [...this.tracked.entries()]) {
        if (prev.machineId !== machineId || seenKeys.has(key)) continue;
        this.tracked.delete(key);
        const matched = this.matchRemote({
          machineId,
          agentId: prev.agentId,
          parentAgentId: prev.parentAgentId,
          projectId: prev.projectId,
          includeParentMatch: false,
        });
        if (matched.length > 0) {
          this.onEvent({
            ts,
            type: 'agent.deleted',
            agentId: prev.agentId,
            parentAgentId: prev.parentAgentId,
            projectId: prev.projectId,
            machineId,
            name: prev.name,
            metadata: prev.metadata,
            matchedRegistrationIds: matched,
          });
        }
      }
    }

    this.baselinedMachines.add(machineId);
    if (complete) {
      for (const row of rows) {
        const state = parseRemoteAgentState(observation?.states?.[row.agentId]);
        if (state) this.applyPushedStatus(sat, row, state);
      }
    }
    if (this.isActive()) this.updatePollTimer();
  }

  private applyPushedStatus(sat: SatelliteConnection, row: SnapshotAgentRow, status: RemoteParsedStatus): void {
    if (!this.hasPushState(sat)) return;
    const machineId = sat.fingerprint.toLowerCase();
    const matched = this.matchRemote({ machineId, agentId: row.agentId, parentAgentId: row.parentAgentId,
      projectId: row.projectId, includeParentMatch: false });
    if (!matched.length) return;
    const prev = this.tracked.get(`${machineId}\u0000${row.agentId}`);
    if (!prev) return;
    const next = status.running ? 'running' : 'sleeping';
    if ((prev.status === 'running') !== status.running) {
      prev.status = next;
      this.onEvent({ ts: this.deps.now(), type: status.running ? 'agent.awake' : 'agent.asleep', agentId: row.agentId,
        parentAgentId: row.parentAgentId, projectId: row.projectId, machineId, metadata: row.metadata,
        matchedRegistrationIds: matched, ...(!status.running ? { sleepReason: status.sleepReason ?? row.sleepReason, exitCode: status.exitCode ?? row.exitCode } : {}) });
    }
    if (status.running) this.applyStatus(machineId, row, matched, status);
    else { prev.turnState = null; prev.waitingFingerprint = null; }
  }

  /**
   * Bounded read-only READ_TOOLS poll across connected satellites for covered running
   * remote targets. Enforces MAX_REMOTE_POLL_TARGETS_PER_CYCLE with round-robin fairness.
   */
  async pollNow(): Promise<void> {
    if (!this.isActive() || this.polling) return;
    this.polling = true;
    try {
      const candidates: Array<{ sat: SatelliteConnection; row: SnapshotAgentRow; matched: string[] }> = [];
      const local = this.deps.localMachineId().toLowerCase();

      for (const sat of this.deps.getSatellites()) {
        if (sat.state !== 'connected' || !sat.snapshot || this.hasPushState(sat)) continue;
        const machineId = sat.fingerprint.toLowerCase();
        if (!machineId || machineId === local || this.awaitingSnapshot.has(machineId)) continue;
        if (!this.baselinedMachines.has(machineId)) {
          this.processSatelliteSnapshot(sat, false);
        }
        for (const row of extractSnapshotRows(sat)) {
          if (row.status !== 'running') continue;
          const matched = this.matchRemote({
            machineId,
            agentId: row.agentId,
            parentAgentId: row.parentAgentId,
            projectId: row.projectId,
            includeParentMatch: false,
          });
          if (matched.length > 0) candidates.push({ sat, row, matched });
        }
      }

      if (candidates.length === 0) return;

      const count = Math.min(candidates.length, MAX_REMOTE_POLL_TARGETS_PER_CYCLE);
      const start = this.pollCursor % candidates.length;
      this.pollCursor = (start + count) % candidates.length;

      for (let i = 0; i < count; i++) {
        const entry = candidates[(start + i) % candidates.length];
        await this.pollSingleTarget(entry.sat.fingerprint.toLowerCase(), entry.row, entry.matched);
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollSingleTarget(machineId: string, row: SnapshotAgentRow, matched: string[]): Promise<void> {
    const result = row.parentAgentId
      ? await this.deps.inspectRemoteHelper(machineId, row.agentId)
      : await this.deps.readRemoteStatus(machineId, row.agentId, row.name ?? row.agentId);
    if (!result.ok) return;

    // A snapshot/cutover while the read was pending makes its result obsolete.
    const sat = this.deps.getSatellite(machineId);
    if (!this.isActive() || this.awaitingSnapshot.has(machineId) || sat && (sat.state !== 'connected' || this.hasPushState(sat))) return;
    this.applyStatus(machineId, row, matched, result.status);
  }

  private applyStatus(machineId: string, row: SnapshotAgentRow, matched: string[], status: RemoteParsedStatus): void {
    const key = `${machineId}\u0000${row.agentId}`;
    let prev = this.tracked.get(key);
    if (!prev) {
      prev = {
        agentId: row.agentId,
        parentAgentId: row.parentAgentId,
        projectId: row.projectId,
        machineId,
        name: row.name,
        status: status.running ? 'running' : 'sleeping',
        turnState: null,
        runtime: status.runtime,
        waitingFingerprint: null,
        errorMessage: null,
        metadata: row.metadata,
      };
      this.rememberTracked(key, prev);
    }

    const ts = this.deps.now();
    const via: 'chat' | 'hook' | 'headless' = status.runtime === 'pty'
      ? 'hook'
      : status.runtime === 'headless'
        ? 'headless'
        : 'chat';
    prev.runtime = status.runtime ?? prev.runtime;
    prev.metadata = row.metadata;

    const prevTurn = prev.turnState;
    const nextTurn = status.turnState;
    prev.turnState = nextTurn;

    if (prevTurn !== 'running' && nextTurn === 'running') {
      prev.waitingFingerprint = null;
      this.onEvent({
        ts,
        type: 'turn.started',
        agentId: row.agentId,
        parentAgentId: row.parentAgentId,
        projectId: row.projectId,
        machineId,
        metadata: row.metadata,
        matchedRegistrationIds: matched,
        via,
      });
    } else if (prevTurn === 'running' && (nextTurn === 'idle' || nextTurn === 'error')) {
      prev.waitingFingerprint = null;
      this.onEvent({
        ts,
        type: 'turn.ended',
        agentId: row.agentId,
        parentAgentId: row.parentAgentId,
        projectId: row.projectId,
        machineId,
        metadata: row.metadata,
        matchedRegistrationIds: matched,
        via,
        outcome: nextTurn === 'error' ? 'failed' : 'completed',
      });
    }

    if (nextTurn === 'waiting_input') {
      const pendingQuestion = status.pendingQuestions[0]
        ? scrubPendingQuestion(status.pendingQuestions[0])
        : null;
      const fp = JSON.stringify(['question', pendingQuestion]);
      if (prev.waitingFingerprint !== fp) {
        prev.waitingFingerprint = fp;
        this.onEvent({
          ts,
          type: 'agent.waiting',
          agentId: row.agentId,
          parentAgentId: row.parentAgentId,
          projectId: row.projectId,
          machineId,
          metadata: row.metadata,
          matchedRegistrationIds: matched,
          via,
          reason: 'question',
          pendingQuestion,
          pendingPermission: null,
        });
      }
    } else if (nextTurn === 'waiting_permission') {
      const pendingPermission = status.pendingPermissions[0]
        ? scrubPendingPermission(status.pendingPermissions[0])
        : null;
      const fp = JSON.stringify(['permission', pendingPermission]);
      if (prev.waitingFingerprint !== fp) {
        prev.waitingFingerprint = fp;
        this.onEvent({
          ts,
          type: 'agent.waiting',
          agentId: row.agentId,
          parentAgentId: row.parentAgentId,
          projectId: row.projectId,
          machineId,
          metadata: row.metadata,
          matchedRegistrationIds: matched,
          via,
          reason: 'permission',
          pendingQuestion: null,
          pendingPermission,
        });
      }
    } else {
      prev.waitingFingerprint = null;
    }
  }

  private rememberTracked(key: string, value: TrackedRemoteAgent): void {
    if (this.tracked.has(key)) this.tracked.delete(key);
    this.tracked.set(key, value);
    while (this.tracked.size > MAX_REMOTE_TRACKED_AGENTS) {
      const oldest = this.tracked.keys().next().value;
      if (oldest === undefined) break;
      this.tracked.delete(oldest);
    }
  }
}
