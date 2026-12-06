/**
 * Durable-agent quota stall & near-limit monitor (#4764, part of #4763 Stage 1).
 *
 * Watches token-free quota evidence and runtime rate-limit signals for running
 * durable agents (local and paired Annex computers) and delivers structured,
 * coalesced, deduplicated alerts to the Dispatcher.
 *
 * Boundaries:
 * - Zero background polling and zero paid prompts: purely reactive to existing
 *   token-free quota reads (provider-quota.ts), live chat session usage/error
 *   events, terminal StopFailure rate_limit hooks, agent wakes (cached-only
 *   peek), and existing remote helper-routing reads over Annex.
 * - Unknown/unmeasured providers (Copilot, API-key logins, stale/failed reads)
 *   stay `unknown` and never produce false-positive alerts unless an actual
 *   runtime `rate_limited` error is observed on a running durable agent.
 * - Remote forwarding uses the existing Annex follower -> lead controller
 *   `send_message` link; no new wire protocol or grants are invented.
 * - Never includes raw CLI error strings, prompts, credentials, or account IDs.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import { formatAgentAddress } from '../../shared/agent-address';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import type { QuotaView } from '../../shared/helper-routing';
import {
  DEFAULT_QUOTA_ALERT_COALESCE_MS,
  DEFAULT_QUOTA_ALERT_HYSTERESIS_DROP_PERCENT,
  DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT,
  DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS,
  QUOTA_ALERT_MAX_BATCH,
  QUOTA_ALERT_VERSION,
  QuotaAlertTracker,
  evaluateQuotaForAgent,
  formatQuotaStallAlertBatch,
  quotaAlertKey,
  sanitizeAlertLabel,
  strictIsoTimestamp,
  type QuotaStallAlert,
} from '../../shared/quota-stall-alert';
import { peekCachedDurableConfig } from './agent-config';
import { agentRegistry, type AgentRegistration } from './agent-registry';
import { forwardAgentCall } from './annex-agent-calls';
import { canReachMachine, getSatellite, onRemoteHelperRoutingRead, type SatelliteConnection } from './annex-client';
import type { McpToolResult } from './clubhouse-mcp/types';
import { getIdentity } from './annex-identity';
import * as annexSettings from './annex-settings';
import { onAppEvent, publishAppEvent, type AppEvent } from './app-event-bus';
import { knownAgent } from './app-event-sources';
import { deliverToDispatcher, dispatcherInboxId, type DispatcherDelivery, type DispatcherDeliveryRequest } from './clubhouse-mcp/tools/dispatcher-delivery';
import { remoteFederationController } from './dispatcher-federation';
import { isFollowingLead, leadRecord } from './dispatcher-federation-lead';
import { dispatcherDisplayName, getDispatcherAgentId, isDispatcherIdentityAgentId, isDispatcherPath } from './dispatcher/dispatcher-service';
import { isDispatcherEnabled } from './dispatcher/dispatcher-settings';
import { clearDispatcherBackgroundWork, noteDispatcherBackgroundWork } from './dispatcher/dispatcher-usage';
import { appLog } from './log-service';
import {
  classifyStartFailure,
  isSyntheticQuotaReset,
  onProviderQuotaSignal,
  peekProviderQuota,
  type ProviderQuotaSignal,
} from './provider-quota';

const NS = 'core:dispatcher';

export interface LocalDurableAgentInfo {
  id: string;
  name: string;
  provider: string;
  model?: string;
  projectName?: string;
  orchestrates?: boolean;
}

export interface QuotaStallMonitorOptions {
  /** Configurable near-limit percentage threshold (default QUOTA_NEAR_LIMIT_PERCENT = 95). */
  nearLimitPercent?: number;
  /** Hysteresis drop below nearLimitPercent before re-arming in the same window (default 5). */
  hysteresisDropPercent?: number;
  /** Deduplication cooldown when resetsAt is unknown (default 30 min). */
  unknownResetCooldownMs?: number;
  /** Batch coalescing delay before delivering to Dispatcher (default 2000 ms). */
  coalesceMs?: number;
}

export interface QuotaStallMonitorDeps {
  now(): number;
  selfMachine(): { id: string; name: string };
  runningLocalDurableAgents(): LocalDurableAgentInfo[];
  peekProviderQuota(providerId: string, options?: { model?: string; now?: number }): QuotaView;
  isSyntheticQuotaReset(providerId: string, resetsAtMs: number): boolean;
  onProviderQuotaSignal(listener: (signal: ProviderQuotaSignal) => void): () => void;
  onAppEvent(listener: (event: AppEvent) => void): () => void;
  publishAppEvent(event: { type: 'agent.quota_alert'; alert: QuotaStallAlert }): void;
  onRemoteHelperRoutingRead(listener: (machine: string, providers: Record<string, unknown>) => void): () => void;
  getSatellite(fingerprint: string): SatelliteConnection | null;
  remoteDispatcherId(machine: string): string | undefined;
  dispatcherEnabled(): boolean;
  dispatcherAgentId(): string | null;
  dispatcherInboxId(targetId: string): string;
  dispatcherDisplayName(): string;
  deliverToDispatcher(req: DispatcherDeliveryRequest): Promise<DispatcherDelivery>;
  noteBackgroundWork(agentId: string): void;
  clearBackgroundWork(agentId: string): void;
  isFollowingLead(): boolean;
  leadMachine(): string | null;
  canReachMachine(machine: string): boolean;
  remoteLeadController(machine: string): { agentId: string; name: string; enabled: boolean } | undefined;
  forwardToLead(
    localDispatcherId: string,
    targetAddress: string,
    targetName: string,
    message: string,
    idempotencyKey: string,
  ): Promise<McpToolResult>;
}

function defaultRunningLocalDurableAgents(): LocalDurableAgentInfo[] {
  const out: LocalDurableAgentInfo[] = [];
  for (const [id, reg] of agentRegistry.getAllRegistrations()) {
    const info = describeLocalDurable(id, reg);
    if (info) out.push(info);
  }
  return out;
}

function describeLocalDurable(id: string, reg: AgentRegistration): LocalDurableAgentInfo | null {
  if (!reg.orchestrator) return null;
  if (isDispatcherIdentityAgentId(id) || isDispatcherPath(reg.projectPath)) return null;
  const known = knownAgent(id);
  if (known?.quick) return null;
  const cached = peekCachedDurableConfig(reg.projectPath, id);
  if (isDisposedAgent(cached)) return null;
  const rawModel = cached?.model;
  const model = typeof rawModel === 'string' && rawModel && rawModel !== 'default' ? rawModel : undefined;
  const orchestrates = known?.orchestrates ?? (cached?.orchestration?.orchestrate === true ? true : undefined);
  const projectBase = reg.projectPath ? path.basename(reg.projectPath) : undefined;
  return {
    id,
    name: sanitizeAlertLabel(known?.name ?? cached?.name ?? id, 80, id),
    provider: reg.orchestrator,
    ...(model && { model }),
    ...(projectBase && { projectName: sanitizeAlertLabel(projectBase, 80) }),
    ...(orchestrates && { orchestrates: true }),
  };
}

function defaultSelfMachine(): { id: string; name: string } {
  const fingerprint = getIdentity()?.fingerprint?.toLowerCase();
  const alias = annexSettings.getSettings().alias;
  return {
    id: fingerprint || 'local',
    name: sanitizeAlertLabel(alias || 'This computer', 80, 'This computer'),
  };
}

const defaultDeps: QuotaStallMonitorDeps = {
  now: () => Date.now(),
  selfMachine: defaultSelfMachine,
  runningLocalDurableAgents: defaultRunningLocalDurableAgents,
  peekProviderQuota,
  isSyntheticQuotaReset,
  onProviderQuotaSignal,
  onAppEvent,
  publishAppEvent,
  onRemoteHelperRoutingRead,
  getSatellite,
  remoteDispatcherId: (machine) => remoteFederationController(machine)?.agentId ?? undefined,
  dispatcherEnabled: isDispatcherEnabled,
  dispatcherAgentId: getDispatcherAgentId,
  dispatcherInboxId,
  dispatcherDisplayName: () => dispatcherDisplayName('chat'),
  deliverToDispatcher,
  noteBackgroundWork: noteDispatcherBackgroundWork,
  clearBackgroundWork: clearDispatcherBackgroundWork,
  isFollowingLead,
  leadMachine: () => leadRecord().lead,
  canReachMachine,
  remoteLeadController: (machine) => {
    const controller = remoteFederationController(machine);
    return controller?.agentId ? { agentId: controller.agentId, name: controller.name, enabled: controller.enabled } : undefined;
  },
  forwardToLead: (localDispatcherId, targetAddress, targetName, message, idempotencyKey) =>
    forwardAgentCall(localDispatcherId, targetAddress, targetName, 'send_message', {
      message,
      idempotency_key: idempotencyKey,
    }),
};

let deps: QuotaStallMonitorDeps = defaultDeps;
let options: Required<QuotaStallMonitorOptions> = {
  nearLimitPercent: DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT,
  hysteresisDropPercent: DEFAULT_QUOTA_ALERT_HYSTERESIS_DROP_PERCENT,
  unknownResetCooldownMs: DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS,
  coalesceMs: DEFAULT_QUOTA_ALERT_COALESCE_MS,
};

let tracker = new QuotaAlertTracker(options);
const pending = new Map<string, QuotaStallAlert>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let deliveryChain: Promise<void> = Promise.resolve();
let stopHandle: (() => void) | null = null;

function sanitizeResetsAt(providerId: string, resetsAt: string | null): string | null {
  if (!resetsAt) return null;
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return null;
  return deps.isSyntheticQuotaReset(providerId, ms) ? null : new Date(ms).toISOString();
}

function enqueueAlert(alert: QuotaStallAlert, now: number): void {
  if (!tracker.recordAlert(alert, now)) return;
  deps.publishAppEvent({ type: 'agent.quota_alert', alert });
  const key = quotaAlertKey(alert.machine.id, alert.agent.id, alert.provider, alert.limitingWindow);
  const existing = pending.get(key);
  // Within one coalescing batch, never downgrade an already-queued exhaustion to near_limit.
  if (existing && existing.state === 'exhausted' && alert.state === 'near_limit') return;
  pending.set(key, alert);
  scheduleFlush();
}

function scheduleFlush(): void {
  if (flushTimer) return;
  const delay = Math.max(0, options.coalesceMs);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushQuotaStallAlerts();
  }, delay);
  flushTimer.unref?.();
}

function evaluateLocalAgentFromCache(
  agent: LocalDurableAgentInfo,
  trigger: 'provider_quota' | 'session_usage',
  now: number,
): void {
  const machine = deps.selfMachine();
  const quota = deps.peekProviderQuota(agent.provider, { ...(agent.model && { model: agent.model }), now });
  const result = evaluateQuotaForAgent(agent.provider, quota, now, {
    ...(agent.model && { model: agent.model }),
    nearLimitPercent: options.nearLimitPercent,
  });

  if (result.kind === 'unknown') {
    tracker.recordUnknown(machine.id, agent.id, agent.provider, now);
    return;
  }

  const resetsAt = sanitizeResetsAt(agent.provider, result.resetsAt);
  if (result.kind === 'healthy') {
    tracker.recordHealthy(machine.id, agent.id, agent.provider, result.limitingWindow, result.usedPercent, resetsAt, now);
    return;
  }

  enqueueAlert({
    version: QUOTA_ALERT_VERSION,
    scope: 'local',
    machine,
    agent: {
      id: agent.id,
      address: agent.id,
      name: agent.name,
      ...(agent.projectName && { projectName: agent.projectName }),
      ...(agent.orchestrates && { orchestrates: true }),
    },
    provider: agent.provider,
    state: result.state,
    trigger,
    limitingWindow: result.limitingWindow,
    usedPercent: result.usedPercent,
    resetsAt,
    observedAt: result.observedAt,
  }, now);
}

function handleRuntimeRateLimit(agentId: string, providerId: string, reportedResetsAtMs: number | undefined, now: number): void {
  const agent = deps.runningLocalDurableAgents().find((a) => a.id === agentId);
  if (!agent) return;
  const provider = agent.provider || providerId;
  const machine = deps.selfMachine();
  const cached = deps.peekProviderQuota(provider, { ...(agent.model && { model: agent.model }), now });
  const evaluated = evaluateQuotaForAgent(provider, cached, now, {
    ...(agent.model && { model: agent.model }),
    nearLimitPercent: options.nearLimitPercent,
  });

  const limitingWindow = evaluated.kind === 'unknown' ? null : evaluated.limitingWindow;
  const usedPercent = evaluated.kind === 'unknown' ? null : evaluated.usedPercent;
  const explicitReset = reportedResetsAtMs !== undefined && Number.isFinite(reportedResetsAtMs) && reportedResetsAtMs > now
    ? sanitizeResetsAt(provider, new Date(reportedResetsAtMs).toISOString())
    : null;
  const cachedReset = evaluated.kind === 'unknown' ? null : sanitizeResetsAt(provider, evaluated.resetsAt);
  const resetsAt = explicitReset ?? cachedReset;

  enqueueAlert({
    version: QUOTA_ALERT_VERSION,
    scope: 'local',
    machine,
    agent: {
      id: agent.id,
      address: agent.id,
      name: agent.name,
      ...(agent.projectName && { projectName: agent.projectName }),
      ...(agent.orchestrates && { orchestrates: true }),
    },
    provider,
    state: 'exhausted',
    trigger: 'runtime_rate_limit',
    limitingWindow,
    usedPercent,
    resetsAt,
    observedAt: new Date(now).toISOString(),
  }, now);
}

function handleQuotaSignal(signal: ProviderQuotaSignal): void {
  if (signal.kind === 'runtime_rate_limited') {
    handleRuntimeRateLimit(signal.agentId, signal.providerId, signal.resetsAt, signal.now);
    return;
  }
  const trigger = signal.source === 'session_event' ? 'session_usage' : 'provider_quota';
  for (const agent of deps.runningLocalDurableAgents()) {
    if (agent.provider !== signal.providerId) continue;
    evaluateLocalAgentFromCache(agent, trigger, signal.now);
  }
}

function handleAppEvent(event: AppEvent): void {
  if (event.type === 'agent.awake') {
    const agent = deps.runningLocalDurableAgents().find((a) => a.id === event.agentId);
    if (!agent) return;
    evaluateLocalAgentFromCache(agent, 'provider_quota', event.at ?? deps.now());
    return;
  }
  if (event.type === 'agent.error' && (event.via === 'hook' || event.via === 'headless')) {
    if (classifyStartFailure(new Error(event.message)) !== 'quota') return;
    const agent = deps.runningLocalDurableAgents().find((a) => a.id === event.agentId);
    if (!agent) return;
    handleRuntimeRateLimit(agent.id, agent.provider, undefined, event.at ?? deps.now());
  }
}

function extractQuotaView(entry: unknown): QuotaView | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const candidate = 'quota' in entry ? (entry as { quota?: unknown }).quota : entry;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const q = candidate as Record<string, unknown>;
  if (typeof q.state !== 'string' || typeof q.source !== 'string') return undefined;
  return candidate as QuotaView;
}

/**
 * Evaluate running durable agents on a connected Annex satellite against
 * provider quota views obtained from an existing remote helper-routing read.
 * Never probes or invents protocol.
 */
export function observeRemoteProviderQuotas(
  machineFingerprint: string,
  providers: Record<string, unknown>,
  now: number = deps.now(),
): void {
  const satellite = deps.getSatellite(machineFingerprint);
  if (!satellite || satellite.state !== 'connected' || !satellite.snapshot) return;
  const snapshot = satellite.snapshot;
  const machineId = satellite.fingerprint.toLowerCase();
  const machineName = sanitizeAlertLabel(satellite.alias || snapshot.machine?.name || machineId, 80, machineId);
  const remoteDispatcherAgentId = (snapshot.dispatcher as { agent?: { id?: unknown } } | undefined)?.agent?.id;
  const federatedDispatcherId = deps.remoteDispatcherId(machineId);

  const projectNames = new Map<string, string>();
  if (Array.isArray(snapshot.projects)) {
    for (const rawProject of snapshot.projects) {
      if (!rawProject || typeof rawProject !== 'object') continue;
      const p = rawProject as { id?: unknown; displayName?: unknown; name?: unknown };
      if (typeof p.id !== 'string') continue;
      const label = typeof p.displayName === 'string' && p.displayName.trim()
        ? p.displayName
        : typeof p.name === 'string' ? p.name : undefined;
      if (label) projectNames.set(p.id, sanitizeAlertLabel(label, 80));
    }
  }

  for (const [projectId, rawAgents] of Object.entries(snapshot.agents ?? {})) {
    if (projectId === DISPATCHER_PROJECT_ID || !Array.isArray(rawAgents)) continue;
    for (const rawAgent of rawAgents) {
      if (!rawAgent || typeof rawAgent !== 'object') continue;
      const agent = rawAgent as Record<string, unknown>;
      if (typeof agent.id !== 'string' || !agent.id) continue;
      if (agent.kind !== 'durable' || agent.status !== 'running' || agent.disposedAt) continue;
      if (agent.projectId === DISPATCHER_PROJECT_ID) continue;
      if (agent.id === remoteDispatcherAgentId || agent.id === federatedDispatcherId) continue;

      const provider = typeof agent.orchestrator === 'string' && agent.orchestrator ? agent.orchestrator : undefined;
      if (!provider) continue;
      const quota = extractQuotaView(providers[provider]);
      if (!quota) continue;

      const model = typeof agent.model === 'string' && agent.model && agent.model !== 'default' ? agent.model : undefined;
      const result = evaluateQuotaForAgent(provider, quota, now, {
        ...(model && { model }),
        nearLimitPercent: options.nearLimitPercent,
      });

      if (result.kind === 'unknown') {
        tracker.recordUnknown(machineId, agent.id, provider, now);
        continue;
      }
      if (result.kind === 'healthy') {
        tracker.recordHealthy(machineId, agent.id, provider, result.limitingWindow, result.usedPercent, result.resetsAt, now);
        continue;
      }

      const projectKey = typeof agent.projectId === 'string' ? agent.projectId : projectId;
      const projectName = projectNames.get(projectKey);
      const orchestrates = (agent.orchestration as { orchestrate?: unknown } | undefined)?.orchestrate === true;
      enqueueAlert({
        version: QUOTA_ALERT_VERSION,
        scope: 'remote',
        machine: { id: machineId, name: machineName },
        agent: {
          id: agent.id,
          address: formatAgentAddress({ agentId: agent.id, machine: machineId }),
          name: sanitizeAlertLabel(agent.name ?? agent.id, 80, agent.id),
          ...(projectName && { projectName }),
          ...(orchestrates && { orchestrates: true }),
        },
        provider,
        state: result.state,
        trigger: 'provider_quota',
        limitingWindow: result.limitingWindow,
        usedPercent: result.usedPercent,
        resetsAt: strictIsoTimestamp(result.resetsAt),
        observedAt: result.observedAt,
      }, now);
    }
  }
}

function batchIdempotencyKey(alerts: readonly QuotaStallAlert[]): string {
  const fingerprint = alerts
    .map((a) => `${a.machine.id}|${a.agent.id}|${a.provider}|${a.state}|${a.limitingWindow ?? 'runtime'}|${a.resetsAt ?? a.observedAt}`)
    .sort()
    .join('\n');
  return `quota-alert:${createHash('sha256').update(fingerprint).digest('hex').slice(0, 32)}`;
}

function reScopeForLead(alerts: readonly QuotaStallAlert[]): QuotaStallAlert[] {
  const self = deps.selfMachine();
  const hasRealFingerprint = self.id !== 'local';
  return alerts.map((alert) => ({
    ...alert,
    scope: 'remote',
    machine: self,
    agent: {
      ...alert.agent,
      address: hasRealFingerprint ? formatAgentAddress({ agentId: alert.agent.id, machine: self.id }) : alert.agent.address,
    },
  }));
}

async function tryForwardLocalBatchToLead(alerts: readonly QuotaStallAlert[]): Promise<boolean> {
  if (!deps.isFollowingLead()) return false;
  const lead = deps.leadMachine();
  const localId = deps.dispatcherAgentId();
  if (!lead || !localId) return false;
  if (!deps.canReachMachine(lead)) return false;
  const controller = deps.remoteLeadController(lead);
  if (!controller?.agentId || !controller.enabled) return false;
  const forwarded = reScopeForLead(alerts);
  const message = formatQuotaStallAlertBatch(forwarded);
  const key = batchIdempotencyKey(forwarded);
  const targetAddress = formatAgentAddress({ agentId: controller.agentId, machine: lead });
  try {
    const result = await deps.forwardToLead(localId, targetAddress, controller.name, message, key);
    if (result.isError) {
      appLog(NS, 'warn', 'Lead Dispatcher refused forwarded quota alert; falling back locally', {
        meta: { count: alerts.length, lead },
      });
      return false;
    }
    appLog(NS, 'info', 'Forwarded quota stall alert to Lead Dispatcher', {
      meta: {
        count: alerts.length,
        lead,
        states: [...new Set(alerts.map((a) => a.state))],
        providers: [...new Set(alerts.map((a) => a.provider))],
      },
    });
    return true;
  } catch (err) {
    // telemetry-exempt: logged; falls back to local Dispatcher when enabled
    appLog(NS, 'warn', 'Could not forward quota alert to Lead Dispatcher', {
      meta: { count: alerts.length, error: err instanceof Error ? err.name : 'unknown' },
    });
    return false;
  }
}

async function deliverBatchToLocalDispatcher(alerts: readonly QuotaStallAlert[]): Promise<void> {
  if (alerts.length === 0) return;
  if (!deps.dispatcherEnabled()) return;
  const dispatcherId = deps.dispatcherAgentId();
  if (!dispatcherId) return;
  const inboxId = deps.dispatcherInboxId(dispatcherId);
  const text = formatQuotaStallAlertBatch(alerts);
  deps.noteBackgroundWork(inboxId);
  try {
    const delivery = await deps.deliverToDispatcher({
      senderId: inboxId,
      targetId: inboxId,
      targetName: deps.dispatcherDisplayName(),
      text,
      routed: [{ fromClubhouse: true, text }],
      taskId: `quota_alert_${deps.now().toString(36)}`,
      submit: true,
      toolName: 'quota_stall_alert',
      args: { count: alerts.length },
      fromAction: true,
      messageOptions: { delivery: 'queued' },
    });
    if (!delivery.delivered) {
      deps.clearBackgroundWork(inboxId);
      appLog(NS, 'warn', 'Quota stall alert was not delivered to local Dispatcher', {
        meta: { count: alerts.length },
      });
      return;
    }
    appLog(NS, 'info', 'Delivered quota stall alert to Dispatcher', {
      meta: {
        count: alerts.length,
        woke: delivery.woke,
        states: [...new Set(alerts.map((a) => a.state))],
        providers: [...new Set(alerts.map((a) => a.provider))],
        scopes: [...new Set(alerts.map((a) => a.scope))],
      },
    });
  } catch (err) {
    deps.clearBackgroundWork(inboxId);
    // telemetry-exempt: logged; monitor must never crash caller or runtime
    appLog(NS, 'warn', 'Failed to deliver quota stall alert to Dispatcher', {
      meta: { count: alerts.length, error: err instanceof Error ? err.name : 'unknown' },
    });
  }
}

async function deliverPendingBatch(batch: QuotaStallAlert[]): Promise<void> {
  if (batch.length === 0) return;
  const localAlerts = batch.filter((a) => a.scope === 'local');
  const remoteAlerts = batch.filter((a) => a.scope === 'remote');
  const forLocalDispatcher: QuotaStallAlert[] = [...remoteAlerts];

  if (localAlerts.length > 0) {
    const forwarded = await tryForwardLocalBatchToLead(localAlerts);
    if (!forwarded) forLocalDispatcher.unshift(...localAlerts);
  }
  if (forLocalDispatcher.length > 0) {
    await deliverBatchToLocalDispatcher(forLocalDispatcher);
  }
}

/** Flush any coalesced quota alerts now. Serialized so deliveries stay in order. */
export function flushQuotaStallAlerts(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const batch = [...pending.values()].slice(0, QUOTA_ALERT_MAX_BATCH);
  pending.clear();
  if (batch.length === 0) return deliveryChain;
  const run = deliveryChain.then(() => deliverPendingBatch(batch), () => deliverPendingBatch(batch));
  deliveryChain = run.catch((): void => undefined);
  return run;
}

/** Read-only snapshot of active (non-expired) durable-agent quota alerts. */
export function getActiveQuotaStallAlerts(now: number = deps.now()): QuotaStallAlert[] {
  return tracker.getActive(now);
}

/**
 * Start monitoring running durable agents for quota stalls and near-limit conditions.
 * Idempotent; returns an unsubscribe/stop function.
 */
export function startQuotaStallMonitor(opts: QuotaStallMonitorOptions = {}): () => void {
  if (stopHandle) return stopHandle;
  options = {
    nearLimitPercent: opts.nearLimitPercent ?? DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT,
    hysteresisDropPercent: opts.hysteresisDropPercent ?? DEFAULT_QUOTA_ALERT_HYSTERESIS_DROP_PERCENT,
    unknownResetCooldownMs: opts.unknownResetCooldownMs ?? DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS,
    coalesceMs: opts.coalesceMs ?? DEFAULT_QUOTA_ALERT_COALESCE_MS,
  };
  tracker = new QuotaAlertTracker(options);

  const unsubs = [
    deps.onProviderQuotaSignal(handleQuotaSignal),
    deps.onAppEvent(handleAppEvent),
    deps.onRemoteHelperRoutingRead((machine, providers) => {
      observeRemoteProviderQuotas(machine, providers);
    }),
  ];

  stopHandle = () => {
    for (const unsub of unsubs) unsub();
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    stopHandle = null;
  };
  return stopHandle;
}

/** For tests: override wired dependencies. Pass null to restore defaults. */
export function _setQuotaStallMonitorDepsForTesting(next: Partial<QuotaStallMonitorDeps> | null): void {
  deps = next ? { ...defaultDeps, ...next } : defaultDeps;
}

/** For tests: stop subscriptions, clear pending/tracked alerts, and restore default deps & options. */
export async function _resetQuotaStallMonitorForTesting(): Promise<void> {
  stopHandle?.();
  stopHandle = null;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pending.clear();
  await deliveryChain;
  deliveryChain = Promise.resolve();
  deps = defaultDeps;
  options = {
    nearLimitPercent: DEFAULT_QUOTA_ALERT_NEAR_LIMIT_PERCENT,
    hysteresisDropPercent: DEFAULT_QUOTA_ALERT_HYSTERESIS_DROP_PERCENT,
    unknownResetCooldownMs: DEFAULT_QUOTA_ALERT_UNKNOWN_RESET_COOLDOWN_MS,
    coalesceMs: DEFAULT_QUOTA_ALERT_COALESCE_MS,
  };
  tracker = new QuotaAlertTracker(options);
}
