/**
 * Safe-point Auto provider failover coordinator for running durable agents (#4766, PR 2).
 *
 * Watches token-free quota signals (provider-quota.ts) and chat lifecycle events
 * (chat-event-bus.ts). Zero background polling and zero model calls.
 *
 * Fail-closed safety invariants:
 * - Only acts on local durable chat agents that explicitly opted in (`autoRouting.enabled === true`
 *   and `autoRouting.paused !== true`). Never touches helpers, Dispatcher, remote agents, or PTYs.
 * - Switches ONLY at verified safe points: `turn_boundary`, `idle`, or `stalled_on_quota`, AND
 *   only when pending permissions === 0, pending questions === 0, and in-flight tools === 0.
 * - NEVER auto-answers or cancels approvals: only a human click answers them.
 * - Preserves queued messages via #4836's freeze + `savePreservedQueue` before stopping, and
 *   bootstraps the new provider session via #4836's deterministic `buildProviderMoveBootstrap`.
 * - Never overwrites or deletes saved `orchestrator`, `model`, `effort`, `contextWindow`, or
 *   legacy config fields.
 * - Reuses per-agent switch cooldowns and hysteresis from PR 1 to prevent flapping.
 */

import {
  evaluateAutoFailoverSafePoint,
  formatAutoSwitchNotice,
  normalizeDurableAgentAutoRouting,
  type DurableAutoSwitchPoint,
} from '../../shared/agent-auto-routing';
import { isDisposedAgent } from '../../shared/agent-helpers';
import type { AgentRuntime, ChatEvent, RuntimePendingSnapshot } from '../../shared/chat';
import type { DurableAgentConfig, ProviderMoveProvenance } from '../../shared/types';
import { durableAgentAutoSwitched } from '../telemetry/feature-events';
import { getDurableConfig, updateDurableConfig } from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { onChatEvent } from './agent-runtime/chat-event-bus';
import { noteNextStartNotice, takeNextStartNotices } from './agent-runtime/stale-session';
import { killAgent, spawnAgent, waitForAgentStopped, type SpawnOutcome } from './agent-system';
import { isDispatcherPath } from './dispatcher/dispatcher-paths';
import { isDispatcherIdentityAgentId } from './dispatcher/dispatcher-service';
import { noteDurableAgentAutoSwitch, resolveDurableAgentWakeProvider } from './durable-agent-auto-routing';
import { appLog } from './log-service';
import { onProviderQuotaSignal, type ProviderQuotaSignal } from './provider-quota';
import {
  buildProviderMoveBootstrap,
  MAX_PRESERVED_FILE_BYTES,
  readPreservedQueue,
  savePreservedQueue,
} from './provider-move-bootstrap';
import { retireQueueInput, retryQueueRemoval, wakeClaims } from './provider-move-wake';

export interface DurableAutoFailoverOptions {
  now?: () => number;
}

interface FailoverTrigger {
  atTurnBoundary?: boolean;
  stalledOnQuota?: boolean;
}

const inProgress = new Set<string>();
const pendingFailoverCheck = new Set<string>();
const stalledOnQuotaAgents = new Set<string>();

let stopHandle: (() => void) | null = null;
let nowFn: () => number = () => Date.now();

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

/** Whether this agent may be moved by Auto at all: opted in, not deleted or a helper, and in no provider change already. */
function autoMayMove(config: DurableAgentConfig | null): config is DurableAgentConfig {
  if (!config || isDisposedAgent(config) || config.parentAgentId || config.providerTransition || config.providerMove?.bootstrapPending) return false;
  const auto = normalizeDurableAgentAutoRouting(config.autoRouting);
  return auto?.enabled === true && auto.paused !== true;
}

const savedConfig = (projectPath: string, agentId: string) =>
  getDurableConfig(projectPath, agentId, { forLaunch: true }).catch((): null => null);

function controlEventModel(runtime: AgentRuntime): string | null | undefined {
  let model: string | null | undefined;
  for (const event of runtime.getSessionControlEvents?.() ?? []) {
    if ((event.type === 'session_started' || event.type === 'session_info') && event.data.model !== undefined) {
      model = event.data.model;
    } else if (event.type === 'model_changed') {
      model = event.data.modelId;
    }
  }
  return model;
}

function liveRunningModel(
  pending: RuntimePendingSnapshot,
  runtime: AgentRuntime,
  reg: { model?: string | null },
): string | null | undefined {
  if (pending.activeModel !== undefined) return pending.activeModel;
  const fromControls = controlEventModel(runtime);
  if (fromControls !== undefined) return fromControls;
  return reg.model;
}

async function evaluateAgentFailover(agentId: string, trigger: FailoverTrigger): Promise<void> {
  if (inProgress.has(agentId)) return;

  const reg = agentRegistry.get(agentId);
  if (!reg || reg.runtime !== 'chat' || !reg.orchestrator) return;
  if (isDispatcherIdentityAgentId(agentId) || isDispatcherPath(reg.projectPath)) return;

  const runtime = getAgentRuntime(agentId);
  if (!runtime || runtime.kind !== 'chat' || !runtime.isRunning()) return;

  const config = await savedConfig(reg.projectPath, agentId);
  if (!autoMayMove(config)) return;

  const initialPending = runtime.getPendingSnapshot?.();
  if (!initialPending) return;

  const isQuotaStalled = trigger.stalledOnQuota === true || stalledOnQuotaAgents.has(agentId);
  const safePointOf = (live: AgentRuntime, pending: RuntimePendingSnapshot) => evaluateAutoFailoverSafePoint({
    runtimeKind: live.kind,
    runtimeState: live.getState(),
    pendingPermissionsCount: pending.pendingPermissionIds.length,
    pendingQuestionsCount: pending.pendingQuestionIds.length,
    hasActiveTurn: pending.hasActiveTurn,
    inFlightToolsCount: pending.inFlightToolCount ?? 0,
    atTurnBoundary: trigger.atTurnBoundary,
    stalledOnQuota: isQuotaStalled,
  });
  const initialSafe = safePointOf(runtime, initialPending);
  if (initialSafe.safe === false) {
    pendingFailoverCheck.add(agentId);
    appLog('core:agent', 'debug', 'Durable agent Auto failover deferred until safe point', {
      meta: { agentId, provider: reg.orchestrator, unsafeReason: initialSafe.reason },
    });
    return;
  }

  if (inProgress.has(agentId)) return; // A second signal can arrive during the config read.
  inProgress.add(agentId);
  try {
    const now = nowFn();
    const runningModel = liveRunningModel(initialPending, runtime, reg);
    const selection = await resolveDurableAgentWakeProvider({
      agentId,
      projectPath: reg.projectPath,
      config,
      currentProvider: reg.orchestrator,
      ...(runningModel !== undefined && { runningModel }),
      now,
    });
    const sameProviderNoOp = selection.action === 'switch'
      && selection.provider === reg.orchestrator
      && (
        !selection.model
        || selection.model.trim().toLowerCase() === 'default'
        || (typeof runningModel === 'string' && selection.model.trim().toLowerCase() === runningModel.trim().toLowerCase())
      );
    if (selection.action !== 'switch' || sameProviderNoOp) {
      pendingFailoverCheck.delete(agentId);
      if (sameProviderNoOp || selection.reason !== 'switch_cooldown') stalledOnQuotaAgents.delete(agentId);
      return;
    }

    const providers = { fromProvider: reg.orchestrator, toProvider: selection.provider };
    const recordSwitch = (outcome: 'switched' | 'deferred_unsafe' | 'failed', safePoint: DurableAutoSwitchPoint) => durableAgentAutoSwitched({
      ...providers,
      reason: selection.reason,
      safePoint,
      level: selection.level,
      outcome,
      policyVersion: selection.policyVersion,
    });

    // Re-read config and freeze queue across atomic safe-point re-verification -> save -> stop.
    const freshConfig = await savedConfig(reg.projectPath, agentId);
    const liveReg = agentRegistry.get(agentId);
    const liveRuntime = getAgentRuntime(agentId);
    if (wakeClaims.has(agentId)) return;
    const freeze = liveRuntime?.kind === 'chat' ? liveRuntime.freezeQueueForStop?.() : undefined;
    // Own the queue across stop, spawn and retirement, including both gaps outside spawnAgent.
    wakeClaims.add(agentId);
    let freezeReleased = false;
    const releaseFreeze = (discard: boolean) => {
      if (freezeReleased) return;
      freezeReleased = true;
      freeze?.release(discard);
    };

    try {
      if (
        !autoMayMove(freshConfig)
        || !liveReg
        || liveReg.runtime !== 'chat'
        || liveReg.orchestrator !== reg.orchestrator
        || !liveRuntime
        || liveRuntime.kind !== 'chat'
        || !liveRuntime.isRunning()
      ) return;

      const frozenPending = freeze ? freeze.snapshot() : liveRuntime.getPendingSnapshot?.();
      if (!frozenPending) return;

      const recheck = safePointOf(liveRuntime, frozenPending);
      if (!recheck.safe) {
        pendingFailoverCheck.add(agentId);
        recordSwitch('deferred_unsafe', initialSafe.safePoint);
        return;
      }

      const effectiveLiveModel = liveRunningModel(frozenPending, liveRuntime, liveReg);
      if (
        selection.provider === reg.orchestrator
        && typeof effectiveLiveModel === 'string'
        && effectiveLiveModel.trim().toLowerCase() === selection.model.trim().toLowerCase()
      ) {
        pendingFailoverCheck.delete(agentId);
        stalledOnQuotaAgents.delete(agentId);
        return;
      }

      await retryQueueRemoval(agentId);
      const prior = await readPreservedQueue(agentId, { strict: true });
      const queued = [...new Map([...prior, ...frozenPending.queuedMessages].map(item => [item.messageId, item])).values()];
      if (frozenPending.queuedMessages.length > 0) {
        try {
          const savedCount = await savePreservedQueue(agentId, queued, { strictCount: true });
          if (savedCount === 0) throw new Error('Preserved queue save returned 0');
        } catch (err) {
          appLog('core:agent', 'error', 'Durable agent Auto failover aborted: could not preserve queued work', {
            meta: { agentId, queuedCount: queued.length, error: errorName(err) },
          });
          recordSwitch('failed', recheck.safePoint);
          return;
        }
      }

      const transcriptSessionId = liveRuntime.getSessionId?.();
      const switchedAt = new Date(now).toISOString();
      const previousModel = effectiveLiveModel !== undefined
        ? (typeof effectiveLiveModel === 'string' && effectiveLiveModel.trim() && effectiveLiveModel.trim().toLowerCase() !== 'default'
          ? effectiveLiveModel.trim()
          : undefined)
        : (freshConfig.model && freshConfig.model !== 'default' ? freshConfig.model : undefined);
      const provenance: ProviderMoveProvenance = {
        previousProvider: reg.orchestrator,
        targetProvider: selection.provider,
        ...(selection.provider === reg.orchestrator && { targetModel: selection.model }),
        reason: `auto_failover:${selection.reason}`,
        movedAt: switchedAt,
        ...(previousModel && { previousModel }),
        ...(freshConfig.effort && { previousEffort: freshConfig.effort }),
        ...(transcriptSessionId && { transcriptSessionId }),
        bootstrapPending: true,
      };

      // Persist pending providerMove bookkeeping BEFORE stopping the runtime so any post-stop
      // failure leaves recovery state intact for the next wake without touching pinned config.
      try {
        await updateDurableConfig(reg.projectPath, agentId, { providerMove: provenance });
      } catch (err) {
        appLog('core:agent', 'error', 'Durable agent Auto failover aborted: could not persist pending providerMove', {
          meta: { agentId, ...providers, error: errorName(err) },
        });
        recordSwitch('failed', recheck.safePoint);
        return;
      }

      await killAgent(agentId, reg.projectPath, reg.orchestrator, 'agent_tool', {
        waitForExit: true,
        by: 'Auto routing',
      });
      releaseFreeze(true);

      const sameProvider = selection.provider === reg.orchestrator;
      const switched = {
        ...providers,
        reason: selection.reason,
        safePoint: recheck.safePoint,
        ...(selection.pool && { toPool: selection.pool }),
        ...(sameProvider && selection.model && selection.model !== 'default' && { toModel: selection.model }),
      };
      const recordPostKillFailure = (stage: string, err?: unknown): void => {
        const priorNotices = takeNextStartNotices(agentId);
        for (const notice of priorNotices) {
          if (notice.code !== 'auto_provider_switched') noteNextStartNotice(agentId, notice);
        }
        const failSubject = sameProvider
          ? `Auto pool switch on ${reg.orchestrator}${selection.pool ? ` to ${selection.pool}` : ''}`
          : `Auto provider switch from ${reg.orchestrator} to ${selection.provider}`;
        noteNextStartNotice(agentId, {
          level: 'warn',
          code: 'auto_provider_switch_failed',
          message: queued.length > 0
            ? `${failSubject} failed. Your ${queued.length} queued message${queued.length === 1 ? '' : 's'} will be delivered on the next wake.`
            : `${failSubject} failed. Queued work and session context will be delivered on the next wake.`,
        });
        appLog('core:agent', 'warn', 'Durable agent Auto failover failed after stop; queued work and bootstrap will be delivered on the next wake', {
          meta: {
            agentId,
            ...switched,
            stage,
            preservedQueuedCount: queued.length,
            ...(err !== undefined && { error: errorName(err) }),
          },
        });
        recordSwitch('failed', recheck.safePoint);
      };

      let stage = 'wait_for_stop';
      let bootstrap: Awaited<ReturnType<typeof buildProviderMoveBootstrap>> | undefined;
      let spawnOutcome: SpawnOutcome | undefined;
      try {
        if (!await waitForAgentStopped(agentId)) {
          recordPostKillFailure(stage);
          return;
        }
        stage = 'build_bootstrap';
        bootstrap = await buildProviderMoveBootstrap(agentId, provenance, queued, { maxQueueChars: MAX_PRESERVED_FILE_BYTES });

        noteNextStartNotice(agentId, {
          level: 'info',
          code: 'auto_provider_switched',
          message: formatAutoSwitchNotice({
            ...switched,
            bootstrapped: true,
          }),
        });
        stage = 'spawn';
        await spawnAgent({
          agentId,
          projectPath: reg.projectPath,
          cwd: freshConfig.worktreePath || reg.projectPath,
          kind: 'durable',
          orchestrator: selection.provider,
          model: selection.model && selection.model !== 'default' ? selection.model : undefined,
          effort: selection.effort || undefined,
          freeAgentMode: freshConfig.freeAgentMode,
          resume: false,
          sessionId: undefined,
          mission: bootstrap.text,
          missionRouted: [{ fromClubhouse: true, text: bootstrap.routedSummary }],
          autoFailoverSwitch: true,
          onOutcome: (outcome) => { spawnOutcome = outcome; },
        });
      } catch (err) {
        // telemetry-exempt: both paths record the failure and a notice without message text.
        if (bootstrap && (err as { code?: unknown })?.code === 'chat_input_outcome_unknown') {
          const problem = await retireQueueInput(agentId, bootstrap.deliveredQueuedIds, 'unknown')
            .catch((error: unknown) => error);
          for (const notice of takeNextStartNotices(agentId)) {
            if (notice.code !== 'auto_provider_switched') noteNextStartNotice(agentId, notice);
          }
          noteNextStartNotice(agentId, {
            level: 'warn', code: 'auto_provider_switch_failed',
            message: problem ? 'Delivery unknown. Check storage and the agent before waking it again.'
              : 'Delivery unknown after the Auto switch. Check the agent before resending any queued messages.',
          });
          recordSwitch('failed', recheck.safePoint);
          return;
        }
        recordPostKillFailure(stage, err);
        return;
      }

      if (spawnOutcome?.runtime === 'not_started') {
        recordPostKillFailure('spawn_not_started');
        return;
      }

      await retireQueueInput(agentId, bootstrap.deliveredQueuedIds, 'confirmed').catch((err: unknown) => {
        // telemetry-exempt: a running agent keeps its handoff. Retirement retries before another delivery.
        appLog('core:agent', 'warn', 'Could not clear delivered preserved queue after Auto failover', {
          meta: { agentId, error: errorName(err) },
        });
      });

      // Clear one-shot bootstrapPending flag and record switch provenance only after spawn succeeded,
      // without touching pinned provider/model/effort.
      await updateDurableConfig(reg.projectPath, agentId, {
        providerMove: { ...provenance, bootstrapPending: false },
        lastAutoSwitch: {
          ...switched,
          switchedAt,
          level: selection.level,
          bootstrapped: true,
          ...(queued.length > 0 && { preservedQueuedCount: queued.length }),
        },
      }).catch((err: unknown) => {
        // telemetry-exempt: spawn already succeeded; log metadata only.
        appLog('core:agent', 'warn', 'Could not clear providerMove.bootstrapPending after Auto failover', {
          meta: { agentId, error: errorName(err) },
        });
      });

      noteDurableAgentAutoSwitch(agentId, now);
      pendingFailoverCheck.delete(agentId);
      stalledOnQuotaAgents.delete(agentId);

      recordSwitch('switched', recheck.safePoint);
      appLog('core:agent', 'info', 'Durable agent Auto failover switched provider at safe point', {
        meta: {
          agentId,
          ...switched,
          level: selection.level,
          policyVersion: selection.policyVersion,
          bootstrapped: true,
          preservedQueuedCount: queued.length,
        },
      });
    } finally {
      wakeClaims.delete(agentId);
      releaseFreeze(false);
    }
  } catch (err) {
    // telemetry-exempt: logged without prompts/secrets.
    appLog('core:agent', 'warn', 'Durable agent Auto failover failed', {
      meta: { agentId, error: errorName(err) },
    });
  } finally {
    inProgress.delete(agentId);
  }
}

function handleQuotaSignal(signal: ProviderQuotaSignal): void {
  if (signal.kind === 'runtime_rate_limited') {
    stalledOnQuotaAgents.add(signal.agentId);
    void evaluateAgentFailover(signal.agentId, { stalledOnQuota: true });
    return;
  }
  for (const [agentId, reg] of agentRegistry.getAllRegistrations()) {
    if (reg.runtime !== 'chat' || !reg.orchestrator) continue;
    if (isDispatcherIdentityAgentId(agentId) || isDispatcherPath(reg.projectPath)) continue;
    void evaluateAgentFailover(agentId, {});
  }
}

function handleChatEvent(event: ChatEvent): void {
  if (event.type === 'session_ended') {
    pendingFailoverCheck.delete(event.agentId);
    stalledOnQuotaAgents.delete(event.agentId);
    return;
  }
  if (event.type === 'turn_ended') {
    void evaluateAgentFailover(event.agentId, { atTurnBoundary: true });
    return;
  }
  if (
    event.type === 'session_state'
    && event.data.state === 'idle'
    && (pendingFailoverCheck.has(event.agentId) || stalledOnQuotaAgents.has(event.agentId))
  ) {
    void evaluateAgentFailover(event.agentId, {});
  }
}

/** Start reactive safe-point Auto failover for opted-in local durable chat agents. */
export function startDurableAgentAutoFailover(opts: DurableAutoFailoverOptions = {}): () => void {
  stopDurableAgentAutoFailover();
  nowFn = opts.now ?? (() => Date.now());
  const stopQuota = onProviderQuotaSignal(handleQuotaSignal);
  const stopChat = onChatEvent(handleChatEvent);
  stopHandle = () => {
    stopQuota();
    stopChat();
    stopHandle = null;
  };
  return stopHandle;
}

export function stopDurableAgentAutoFailover(): void {
  stopHandle?.();
  stopHandle = null;
}

export function _resetDurableAgentAutoFailoverForTesting(): void {
  stopDurableAgentAutoFailover();
  inProgress.clear();
  pendingFailoverCheck.clear();
  stalledOnQuotaAgents.clear();
  nowFn = () => Date.now();
}
